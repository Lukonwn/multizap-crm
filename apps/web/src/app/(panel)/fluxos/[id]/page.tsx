'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { ArrowLeft, Pause, Play, Save, Trash2 } from 'lucide-react';
import type { FlowDefinition } from '@multizap/shared';
import { Alert, Badge, Button, Card, Field, Input, Spinner } from '@multizap/ui';
import { ApiError } from '@/lib/api';
import { useAccounts } from '@/lib/accounts';
import { useFlow, useFlowMutation } from '@/lib/flows';
import { useGateways } from '@/lib/payments';
import { Textarea } from '@/components/ai/textarea';
import { StepList } from '@/components/flows/step-editor';

const STATUS = {
  DRAFT: { label: 'Rascunho', tone: 'neutral' },
  ACTIVE: { label: 'Ativo', tone: 'success' },
  PAUSED: { label: 'Pausado', tone: 'warning' },
} as const;

export default function FlowEditorPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const q = useFlow(id);
  const gw = useGateways();
  const accounts = useAccounts();
  const save = useFlowMutation();
  const status = useFlowMutation();
  const del = useFlowMutation();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [keywords, setKeywords] = useState('');
  const [accountId, setAccountId] = useState('');
  const [def, setDef] = useState<FlowDefinition>({ steps: [] });
  const [dirty, setDirty] = useState(false);
  const [loadedVersion, setLoaded] = useState<string>('');

  const flow = q.data?.flow;
  useEffect(() => {
    if (!flow) return;
    const key = `${flow.id}:${flow.version}:${flow.updatedAt}`;
    if (key === loadedVersion || dirty) return;
    setName(flow.name);
    setDescription(flow.description ?? '');
    setKeywords(flow.keywords.join(', '));
    setAccountId(flow.accountId ?? '');
    setDef(flow.definition);
    setLoaded(key);
  }, [flow, loadedVersion, dirty]);

  if (q.isLoading) return <Spinner />;
  if (!flow) return <Alert tone="danger">Fluxo não encontrado.</Alert>;

  const st = STATUS[flow.status];
  const payAccounts = (gw.data?.accounts ?? [])
    .filter((a) => a.status === 'ACTIVE')
    .map((a) => ({ id: a.id, label: `${a.gatewayName} · ${a.name}` }));
  const touch = () => setDirty(true);
  const err = (save.error ?? status.error) as Error | null;
  const fieldErrors =
    err instanceof ApiError && err.fields?.definition ? err.fields.definition : [];

  const onSave = () =>
    save.mutate(
      {
        path: `/flows/${id}`,
        method: 'PATCH',
        json: {
          name,
          description,
          triggerType: 'KEYWORD',
          keywords: keywords
            .split(',')
            .map((k) => k.trim())
            .filter(Boolean),
          accountId: accountId || null,
          definition: def,
        },
      },
      { onSuccess: () => setDirty(false) },
    );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Link
          href="/fluxos"
          className="inline-flex items-center gap-1 text-sm text-muted hover:text-fg"
        >
          <ArrowLeft className="h-4 w-4" /> Fluxos
        </Link>
        <Badge tone={st.tone} dot>
          {st.label}
        </Badge>
        {dirty && <span className="text-xs text-warning">Alterações não salvas</span>}
        <div className="ml-auto flex flex-wrap gap-2">
          <Button loading={save.isPending} disabled={!dirty} onClick={onSave}>
            <Save className="h-4 w-4" /> Salvar
          </Button>
          {flow.status === 'ACTIVE' ? (
            <Button
              variant="secondary"
              loading={status.isPending}
              onClick={() =>
                status.mutate({ path: `/flows/${id}/status`, json: { status: 'PAUSED' } })
              }
            >
              <Pause className="h-4 w-4" /> Pausar
            </Button>
          ) : (
            <Button
              variant="secondary"
              loading={status.isPending}
              disabled={dirty}
              title={dirty ? 'Salve antes de ativar' : undefined}
              onClick={() =>
                status.mutate({ path: `/flows/${id}/status`, json: { status: 'ACTIVE' } })
              }
            >
              <Play className="h-4 w-4" /> Ativar
            </Button>
          )}
          <Button
            variant="ghost"
            onClick={() => {
              if (confirm('Excluir este fluxo? Só é possível se nunca foi executado.'))
                del.mutate(
                  { path: `/flows/${id}`, method: 'DELETE' },
                  { onSuccess: () => router.push('/fluxos') },
                );
            }}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      </div>
      {err && <Alert tone="danger">{err.message}</Alert>}
      {del.error && <Alert tone="danger">{(del.error as Error).message}</Alert>}
      {fieldErrors.length > 1 && (
        <Alert tone="danger">
          <ul className="list-disc pl-4">
            {fieldErrors.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </Alert>
      )}

      <Card className="grid gap-4 p-4 sm:grid-cols-2">
        <Field label="Nome" htmlFor="f-name">
          <Input
            id="f-name"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              touch();
            }}
          />
        </Field>
        <Field label="Instância" htmlFor="f-acc" hint="Em qual WhatsApp o fluxo vale.">
          <select
            id="f-acc"
            className="h-10 w-full rounded-lg border border-border bg-bg-soft px-3 text-sm text-fg"
            value={accountId}
            onChange={(e) => {
              setAccountId(e.target.value);
              touch();
            }}
          >
            <option value="">Todas as instâncias</option>
            {(Array.isArray(accounts.data) ? accounts.data : (accounts.data?.items ?? [])).map(
              (a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ),
            )}
          </select>
        </Field>
        <div className="sm:col-span-2">
          <Field
            label="Palavras-chave que iniciam o fluxo (separe por vírgula)"
            htmlFor="f-kw"
            hint="Ex.: quero o curso, informações. Sem diferenciar maiúsculas e acentos."
          >
            <Input
              id="f-kw"
              value={keywords}
              onChange={(e) => {
                setKeywords(e.target.value);
                touch();
              }}
            />
          </Field>
        </div>
        <div className="sm:col-span-2">
          <Field label="Descrição (opcional)" htmlFor="f-desc">
            <Textarea
              id="f-desc"
              rows={2}
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                touch();
              }}
            />
          </Field>
        </div>
      </Card>

      <div>
        <h2 className="mb-2 text-sm font-semibold text-fg">Passos</h2>
        <StepList
          steps={def.steps}
          accounts={payAccounts}
          problems={flow.problems}
          onChange={(steps) => {
            setDef({ steps });
            touch();
          }}
        />
        {!!flow.problems.length && (
          <p className="mt-2 text-xs text-subtle">
            Os avisos em vermelho valem para a última versão salva e impedem a ativação.
          </p>
        )}
      </div>
    </div>
  );
}
