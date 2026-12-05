'use client';
import { useState } from 'react';
import { Paperclip, Trash2, X } from 'lucide-react';
import { type NodeType } from '@multizap/shared';
import { Button, Field, Input, Modal, Select } from '@multizap/ui';
import { Textarea } from '@/components/ai/textarea';
import { useAssets } from '@/lib/assets';
import { NODE_META } from './catalog';

type Data = Record<string, unknown>;
export interface PayAccount {
  id: string;
  label: string;
}

const MEDIA: Partial<Record<NodeType, { prefix: string; label: string }>> = {
  image: { prefix: 'image/', label: 'imagem' },
  video: { prefix: 'video/', label: 'vídeo' },
  audio: { prefix: 'audio/', label: 'áudio' },
  document: { prefix: '', label: 'arquivo' },
  delivery: { prefix: '', label: 'arquivo' },
};

function AssetPicker({
  type,
  open,
  onClose,
  onPick,
}: {
  type: NodeType;
  open: boolean;
  onClose: () => void;
  onPick: (a: { id: string; name: string }) => void;
}) {
  const [q, setQ] = useState('');
  const list = useAssets({ q, page: 1 });
  const prefix = MEDIA[type]?.prefix ?? '';
  const items = (list.data?.items ?? []).filter(
    (a) => a.hasFile && (!prefix || a.mimeType?.startsWith(prefix)),
  );
  return (
    <Modal open={open} onOpenChange={(o) => !o && onClose()} title="Escolher da biblioteca">
      <div className="space-y-3 p-5">
        <Input placeholder="Buscar pelo nome…" value={q} onChange={(e) => setQ(e.target.value)} />
        <ul className="max-h-72 divide-y divide-border overflow-auto rounded-lg border border-border">
          {items.map((a) => (
            <li key={a.id}>
              <button
                type="button"
                className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-surface-2"
                onClick={() => {
                  onPick({ id: a.id, name: a.name });
                  onClose();
                }}
              >
                <span className="truncate">{a.name}</span>
                <span className="shrink-0 text-xs text-subtle">{a.mimeType}</span>
              </button>
            </li>
          ))}
          {!items.length && (
            <li className="px-3 py-6 text-center text-sm text-muted">
              {list.isLoading
                ? 'Carregando…'
                : 'Nenhum arquivo compatível. Envie em Biblioteca de Arquivos.'}
            </li>
          )}
        </ul>
      </div>
    </Modal>
  );
}

const num = (v: string) => (v === '' ? 0 : Math.max(0, Math.floor(Number(v))));

/** Duração em segundos editada como número + unidade. */
function Duration({
  id,
  label,
  value,
  onChange,
  min = 1,
  hint,
}: {
  id: string;
  label: string;
  value: number;
  onChange: (s: number) => void;
  min?: number;
  hint?: string;
}) {
  const unit =
    value >= 3600 && value % 3600 === 0 ? 3600 : value >= 60 && value % 60 === 0 ? 60 : 1;
  const [u, setU] = useState(unit);
  return (
    <Field label={label} htmlFor={id} hint={hint}>
      <div className="flex gap-2">
        <Input
          id={id}
          type="number"
          min={Math.ceil(min / u)}
          value={Math.round(value / u) || ''}
          onChange={(e) => onChange(num(e.target.value) * u)}
        />
        <Select
          aria-label="Unidade"
          className="w-28"
          value={u}
          onChange={(e) => {
            const nu = Number(e.target.value);
            onChange(Math.max(min, Math.round(value / u) * nu));
            setU(nu);
          }}
        >
          <option value={1}>segundos</option>
          <option value={60}>minutos</option>
          <option value={3600}>horas</option>
        </Select>
      </div>
    </Field>
  );
}

export function Inspector({
  id,
  type,
  data,
  problems,
  accounts,
  gotoTargets,
  onChange,
  onDelete,
  onClose,
  readOnly,
}: {
  id: string;
  type: NodeType;
  data: Data;
  problems: string[];
  accounts: PayAccount[];
  gotoTargets: { id: string; label: string }[];
  onChange: (patch: Data) => void;
  onDelete: () => void;
  onClose: () => void;
  readOnly: boolean;
}) {
  const [picking, setPicking] = useState(false);
  const meta = NODE_META[type];
  const s = (k: string) => String(data[k] ?? '');
  const text = (k: string, label: string, rows = 4, hint?: string) => (
    <Field label={label} htmlFor={`i-${k}`} hint={hint}>
      <Textarea
        id={`i-${k}`}
        rows={rows}
        value={s(k)}
        disabled={readOnly}
        onChange={(e) => onChange({ [k]: e.target.value })}
      />
    </Field>
  );
  const asset = (
    <Field label={`Arquivo (${MEDIA[type]?.label ?? 'arquivo'})`} htmlFor="i-asset">
      <div className="flex items-center gap-2">
        <Button
          id="i-asset"
          type="button"
          variant="secondary"
          disabled={readOnly}
          onClick={() => setPicking(true)}
        >
          <Paperclip className="h-4 w-4" /> {data.assetId ? 'Trocar' : 'Escolher'}
        </Button>
        <span className="min-w-0 truncate text-sm text-muted">
          {s('assetName') || (data.assetId ? 'Arquivo selecionado' : 'Nenhum arquivo')}
        </span>
      </div>
      <AssetPicker
        type={type}
        open={picking}
        onClose={() => setPicking(false)}
        onPick={(a) => onChange({ assetId: a.id, assetName: a.name })}
      />
    </Field>
  );

  return (
    <aside className="flex h-full w-80 shrink-0 flex-col border-l border-border bg-surface">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <h3 className="text-sm font-semibold">{meta.label}</h3>
        <button
          type="button"
          onClick={onClose}
          className="rounded-md p-1 text-muted hover:bg-surface-2 hover:text-fg"
          aria-label="Fechar painel"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="flex-1 space-y-4 overflow-auto p-4">
        {problems.map((p) => (
          <p key={p} className="rounded-lg bg-danger-soft px-3 py-2 text-xs text-danger">
            {p}
          </p>
        ))}
        {type === 'start' && (
          <p className="text-sm text-muted">
            O fluxo começa aqui, quando o contato envia uma das palavras-chave (configure em
            “Configurações do fluxo”) ou quando você inicia manualmente.
          </p>
        )}
        {type === 'text' &&
          text('text', 'Mensagem', 6, 'Use {{nome}}, {{telefone}} ou variáveis das perguntas.')}
        {(type === 'image' || type === 'video' || type === 'audio' || type === 'document') && (
          <>
            {asset}
            {type !== 'audio' && text('caption', 'Legenda (opcional)', 3)}
          </>
        )}
        {type === 'typing' && (
          <Duration
            id="i-typing"
            label="Mostrar “digitando…” por"
            value={Number(data.seconds ?? 3)}
            onChange={(v) => onChange({ seconds: Math.min(60, v) })}
            hint="Até 60 segundos."
          />
        )}
        {type === 'ask' && (
          <>
            {text('text', 'Pergunta', 4)}
            <Field
              label="Guardar a resposta em"
              htmlFor="i-saveAs"
              hint={`Depois use {{${s('saveAs') || 'resposta'}}} nas mensagens.`}
            >
              <Input
                id="i-saveAs"
                value={s('saveAs')}
                disabled={readOnly}
                onChange={(e) => onChange({ saveAs: e.target.value.toLowerCase() })}
              />
            </Field>
            <Duration
              id="i-ask-timeout"
              label="Esperar a resposta por"
              min={60}
              value={Number(data.timeoutSeconds ?? 86_400)}
              onChange={(v) => onChange({ timeoutSeconds: Math.max(60, v) })}
              hint="Depois disso, segue pela saída “Sem resposta”."
            />
          </>
        )}
        {type === 'delay' && (
          <Duration
            id="i-delay"
            label="Esperar"
            value={Number(data.seconds ?? 60)}
            onChange={(v) => onChange({ seconds: v })}
          />
        )}
        {type === 'randomizer' && (
          <Field label="Número de caminhos" htmlFor="i-branches">
            <Select
              id="i-branches"
              value={Number(data.branches ?? 2)}
              disabled={readOnly}
              onChange={(e) => onChange({ branches: Number(e.target.value) })}
            >
              {[2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n} caminhos (chance igual)
                </option>
              ))}
            </Select>
          </Field>
        )}
        {type === 'goto' && (
          <Field label="Ir para o bloco" htmlFor="i-goto">
            <Select
              id="i-goto"
              value={s('targetId')}
              disabled={readOnly}
              onChange={(e) => onChange({ targetId: e.target.value })}
            >
              <option value="">Escolha…</option>
              {gotoTargets
                .filter((t) => t.id !== id)
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
            </Select>
          </Field>
        )}
        {type === 'payment' && (
          <>
            <Field label="Valor (R$)" htmlFor="i-amount" hint="Mínimo R$ 1,00.">
              <Input
                id="i-amount"
                type="number"
                step="0.01"
                min="1"
                value={data.amountCents ? Number(data.amountCents) / 100 : ''}
                disabled={readOnly}
                onChange={(e) =>
                  onChange({ amountCents: Math.round(Number(e.target.value) * 100) })
                }
              />
            </Field>
            <Field label="Produto (aparece na cobrança)" htmlFor="i-product">
              <Input
                id="i-product"
                value={s('productName')}
                disabled={readOnly}
                onChange={(e) => onChange({ productName: e.target.value })}
              />
            </Field>
            <Field
              label="E-mail do cliente"
              htmlFor="i-email"
              hint="A AmploPay exige. Use {{email}} se perguntou antes; vazio usa o e-mail padrão do servidor."
            >
              <Input
                id="i-email"
                value={s('customerEmail')}
                disabled={readOnly}
                onChange={(e) => onChange({ customerEmail: e.target.value })}
              />
            </Field>
            <Field label="Conta de pagamento" htmlFor="i-sel">
              <Select
                id="i-sel"
                disabled={readOnly}
                value={
                  (data.selection as { mode?: string; accountId?: string } | undefined)?.mode ===
                  'MANUAL'
                    ? ((data.selection as { accountId?: string }).accountId ?? '')
                    : ''
                }
                onChange={(e) =>
                  onChange({
                    selection: e.target.value
                      ? { mode: 'MANUAL', accountId: e.target.value }
                      : { mode: 'AUTOMATIC' },
                  })
                }
              >
                <option value="">Automática (padrão)</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </Select>
            </Field>
            {text('instructions', 'Texto junto do PIX (opcional)', 2)}
            <Duration
              id="i-pay-timeout"
              label="Esperar o pagamento por"
              min={60}
              value={Number(data.timeoutSeconds ?? 3600)}
              onChange={(v) => onChange({ timeoutSeconds: Math.max(60, v) })}
              hint="Depois disso, segue por “Não pago”."
            />
            <p className="text-xs text-muted">
              Envia QR Code e código copia e cola, espera a confirmação e segue por “Pago” ou “Não
              pago”.
            </p>
          </>
        )}
        {type === 'delivery' && (
          <>
            <p className="rounded-lg bg-accent-soft px-3 py-2 text-xs text-fg">
              Só pode ser ligado à saída “Pago”. Cada conteúdo é liberado uma única vez por venda.
            </p>
            <Field label="Identificador do conteúdo" htmlFor="i-key" hint="Ex.: curso, ebook-1.">
              <Input
                id="i-key"
                value={s('contentKey')}
                disabled={readOnly}
                onChange={(e) => onChange({ contentKey: e.target.value.toLowerCase() })}
              />
            </Field>
            {text('text', 'Mensagem de entrega', 5, 'Ex.: link de acesso. Aceita {{nome}}.')}
            {asset}
          </>
        )}
        {type === 'note' && text('text', 'Anotação', 5)}
      </div>
      {type !== 'start' && !readOnly && (
        <div className="border-t border-border p-3">
          <Button variant="ghost" className="w-full text-danger" onClick={onDelete}>
            <Trash2 className="h-4 w-4" /> Excluir bloco
          </Button>
        </div>
      )}
    </aside>
  );
}
