'use client';
import { useState } from 'react';
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import {
  PAYMENT_CONDITION_STATUSES,
  type ConditionStep,
  type Problem,
  type Step,
} from '@multizap/shared';
import { Button, Field as BaseField, Input, Select, cn } from '@multizap/ui';
import { Textarea } from '@/components/ai/textarea';

function Field(p: { label: string; hint?: string; children: React.ReactNode }) {
  return <BaseField htmlFor={`fld-${p.label}`} {...p} />;
}

export const STEP_LABEL: Record<Step['type'], string> = {
  send_text: 'Enviar mensagem',
  ask: 'Perguntar e guardar a resposta',
  delay: 'Esperar um tempo',
  create_charge: 'Criar cobrança PIX',
  send_payment: 'Enviar pagamento (QR Code + copia e cola)',
  wait_payment: 'Aguardar pagamento',
  payment_condition: 'Se o pagamento…',
  release_content: 'Liberar conteúdo',
  post_sale: 'Pós-venda',
  end: 'Encerrar fluxo',
};

const STATUS_LABEL: Record<string, string> = {
  COMPLETED: 'Pago',
  PENDING: 'Pendente',
  EXPIRED: 'Expirado',
  CANCELED: 'Cancelado',
  FAILED: 'Falhou',
  REFUNDED: 'Reembolsado',
  CHARGED_BACK: 'Chargeback',
  TIMEOUT: 'Prazo esgotado sem pagar',
};

const newId = () => `s${Math.random().toString(36).slice(2, 8)}`;

export function blankStep(type: Step['type']): Step {
  const id = newId();
  switch (type) {
    case 'send_text':
      return { id, type, text: '' };
    case 'ask':
      return { id, type, text: '', saveAs: 'email' };
    case 'delay':
      return { id, type, seconds: 300 };
    case 'create_charge':
      return {
        id,
        type,
        amountCents: 4990,
        productName: '',
        customerEmail: '',
        selection: { mode: 'AUTOMATIC' },
      };
    case 'send_payment':
      return { id, type, includeQr: true, includeCode: true, instructions: '' };
    case 'wait_payment':
      return { id, type, timeoutSeconds: 3600 };
    case 'payment_condition':
      return { id, type, statuses: ['COMPLETED'], then: [], else: [] };
    case 'release_content':
      return { id, type, contentKey: 'conteudo', text: '' };
    case 'post_sale':
      return { id, type, text: '' };
    case 'end':
      return { id, type };
  }
}

const reais = (c: number) => (c / 100).toFixed(2).replace('.', ',');
const toCents = (v: string) => {
  const n = Number(v.replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
};

function Minutes({
  label,
  seconds,
  onChange,
  min = 1,
}: {
  label: string;
  seconds: number;
  onChange: (s: number) => void;
  min?: number;
}) {
  return (
    <Field label={label}>
      <Input
        type="number"
        min={min}
        value={Math.round(seconds / 60)}
        onChange={(e) => onChange(Math.max(min, Number(e.target.value) || min) * 60)}
      />
    </Field>
  );
}

function Fields({
  step,
  set,
  accounts,
}: {
  step: Step;
  set: (s: Step) => void;
  accounts: { id: string; label: string }[];
}) {
  const up = (p: object) => set({ ...step, ...p } as Step);
  switch (step.type) {
    case 'send_text':
    case 'post_sale':
      return (
        <div className="space-y-3">
          <Field label="Mensagem" hint="Variáveis: {{nome}}, {{valor}}, {{produto}}, {{email}}…">
            <Textarea rows={3} value={step.text} onChange={(e) => up({ text: e.target.value })} />
          </Field>
          {step.type === 'post_sale' && (
            <Minutes
              label="Enviar depois de (minutos, 0 = na hora)"
              seconds={step.delaySeconds ?? 0}
              min={0}
              onChange={(s) => up({ delaySeconds: s || undefined })}
            />
          )}
        </div>
      );
    case 'ask':
      return (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <Field label="Pergunta">
              <Textarea rows={2} value={step.text} onChange={(e) => up({ text: e.target.value })} />
            </Field>
          </div>
          <Field label="Guardar a resposta em" hint="Use depois como {{nome_da_variavel}}.">
            <Input
              value={step.saveAs}
              onChange={(e) =>
                up({ saveAs: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })
              }
            />
          </Field>
          <Minutes
            label="Desistir se não responder em (minutos)"
            seconds={step.timeoutSeconds ?? 86_400}
            onChange={(s) => up({ timeoutSeconds: s })}
          />
        </div>
      );
    case 'delay':
      return (
        <Minutes
          label="Esperar (minutos)"
          seconds={step.seconds}
          onChange={(s) => up({ seconds: s })}
        />
      );
    case 'create_charge':
      return (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Valor (R$)">
            <Input
              inputMode="decimal"
              defaultValue={reais(step.amountCents)}
              onBlur={(e) => up({ amountCents: toCents(e.target.value) })}
            />
          </Field>
          <Field label="Produto">
            <Input
              value={step.productName ?? ''}
              onChange={(e) => up({ productName: e.target.value })}
            />
          </Field>
          <Field
            label="E-mail do cliente"
            hint="Ex.: {{email}} (de uma pergunta anterior). Vazio usa o e-mail padrão do servidor."
          >
            <Input
              value={step.customerEmail ?? ''}
              onChange={(e) => up({ customerEmail: e.target.value })}
            />
          </Field>
          <Field label="Conta de pagamento">
            <Select
              value={step.selection.mode === 'MANUAL' ? (step.selection.accountId ?? '') : ''}
              onChange={(e) =>
                up({
                  selection: e.target.value
                    ? { mode: 'MANUAL', accountId: e.target.value }
                    : { mode: 'AUTOMATIC' },
                })
              }
            >
              <option value="">Automática (conta padrão)</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      );
    case 'send_payment':
      return (
        <div className="space-y-3">
          <Field label="Instruções junto do QR Code (opcional)">
            <Input
              value={step.instructions ?? ''}
              onChange={(e) => up({ instructions: e.target.value })}
            />
          </Field>
          <div className="flex flex-wrap gap-4 text-sm text-fg">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={step.includeQr}
                onChange={(e) => up({ includeQr: e.target.checked })}
                className="h-4 w-4 accent-[var(--color-accent)]"
              />
              QR Code
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={step.includeCode}
                onChange={(e) => up({ includeCode: e.target.checked })}
                className="h-4 w-4 accent-[var(--color-accent)]"
              />
              Copia e cola
            </label>
          </div>
        </div>
      );
    case 'wait_payment':
      return (
        <Minutes
          label="Esperar o pagamento por (minutos)"
          seconds={step.timeoutSeconds}
          min={1}
          onChange={(s) => up({ timeoutSeconds: s })}
        />
      );
    case 'release_content':
      return (
        <div className="space-y-3">
          <Field label="Nome do conteúdo" hint="Cada conteúdo só é liberado uma vez por venda.">
            <Input
              value={step.contentKey}
              onChange={(e) =>
                up({ contentKey: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '') })
              }
            />
          </Field>
          <Field label="Mensagem com o conteúdo (link, instruções…)">
            <Textarea rows={3} value={step.text} onChange={(e) => up({ text: e.target.value })} />
          </Field>
        </div>
      );
    case 'payment_condition':
      return (
        <Field label="Quando o pagamento estiver em…">
          <div className="flex flex-wrap gap-3 text-sm text-fg">
            {PAYMENT_CONDITION_STATUSES.map((s) => (
              <label key={s} className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={step.statuses.includes(s)}
                  onChange={(e) =>
                    up({
                      statuses: e.target.checked
                        ? [...step.statuses, s]
                        : step.statuses.filter((x) => x !== s),
                    })
                  }
                  className="h-4 w-4 accent-[var(--color-accent)]"
                />
                {STATUS_LABEL[s]}
              </label>
            ))}
          </div>
        </Field>
      );
    case 'end':
      return <p className="text-xs text-subtle">O fluxo termina aqui.</p>;
  }
}

function AddStep({ onAdd, depth }: { onAdd: (s: Step) => void; depth: number }) {
  const [v, setV] = useState('');
  const types = (Object.keys(STEP_LABEL) as Step['type'][]).filter(
    (t) => t !== 'payment_condition' || depth < 3,
  );
  return (
    <div className="flex items-center gap-2">
      <Select
        aria-label="Adicionar passo"
        className="max-w-xs"
        value={v}
        onChange={(e) => {
          const t = e.target.value as Step['type'];
          if (t) onAdd(blankStep(t));
          setV('');
        }}
      >
        <option value="">+ Adicionar passo…</option>
        {types.map((t) => (
          <option key={t} value={t}>
            {STEP_LABEL[t]}
          </option>
        ))}
      </Select>
    </div>
  );
}

export function StepList({
  steps,
  onChange,
  accounts,
  problems,
  depth = 1,
}: {
  steps: Step[];
  onChange: (s: Step[]) => void;
  accounts: { id: string; label: string }[];
  problems: Problem[];
  depth?: number;
}) {
  const replace = (i: number, s: Step) => onChange(steps.map((x, k) => (k === i ? s : x)));
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= steps.length) return;
    const c = [...steps];
    [c[i], c[j]] = [c[j]!, c[i]!];
    onChange(c);
  };
  return (
    <div className="space-y-3">
      {steps.map((s, i) => {
        const own = problems.filter((p) => p.stepId === s.id);
        return (
          <div
            key={s.id}
            className={cn(
              'rounded-lg border bg-surface p-3',
              own.length ? 'border-danger/50' : 'border-border',
            )}
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-fg">
                {i + 1}. {STEP_LABEL[s.type]}
              </span>
              <div className="flex gap-1">
                <Button size="sm" variant="ghost" aria-label="Subir" onClick={() => move(i, -1)}>
                  <ArrowUp className="h-3.5 w-3.5" />
                </Button>
                <Button size="sm" variant="ghost" aria-label="Descer" onClick={() => move(i, 1)}>
                  <ArrowDown className="h-3.5 w-3.5" />
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="Remover passo"
                  onClick={() => onChange(steps.filter((_, k) => k !== i))}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
            <Fields step={s} set={(n) => replace(i, n)} accounts={accounts} />
            {s.type === 'payment_condition' && (
              <div className="mt-3 grid gap-3 lg:grid-cols-2">
                {(['then', 'else'] as const).map((branch) => (
                  <div key={branch} className="rounded-lg border border-dashed border-border p-3">
                    <p className="mb-2 text-xs font-medium uppercase text-subtle">
                      {branch === 'then' ? 'Então' : 'Senão'}
                    </p>
                    <StepList
                      steps={(s as ConditionStep)[branch]}
                      onChange={(n) => replace(i, { ...(s as ConditionStep), [branch]: n })}
                      accounts={accounts}
                      problems={problems}
                      depth={depth + 1}
                    />
                  </div>
                ))}
              </div>
            )}
            {own.map((p) => (
              <p key={p.message} className="mt-2 text-xs text-danger">
                {p.message}
              </p>
            ))}
          </div>
        );
      })}
      <AddStep depth={depth} onAdd={(s) => onChange([...steps, s])} />
    </div>
  );
}
