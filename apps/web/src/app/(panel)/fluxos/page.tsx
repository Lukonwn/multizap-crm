'use client';
import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Plus, Workflow } from 'lucide-react';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Modal,
  Spinner,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Table,
  type Tone,
} from '@multizap/ui';
import { formatDateTime } from '@/lib/format';
import { useFlowMutation, useFlowRun, useFlowRuns, useFlows, type FlowRunDTO } from '@/lib/flows';

const FLOW_STATUS: Record<string, { label: string; tone: Tone }> = {
  DRAFT: { label: 'Rascunho', tone: 'neutral' },
  ACTIVE: { label: 'Ativo', tone: 'success' },
  PAUSED: { label: 'Pausado', tone: 'warning' },
};
const RUN_STATUS: Record<FlowRunDTO['status'], { label: string; tone: Tone }> = {
  RUNNING: { label: 'Executando', tone: 'info' },
  WAITING: { label: 'Aguardando', tone: 'warning' },
  COMPLETED: { label: 'Concluído', tone: 'success' },
  FAILED: { label: 'Falhou', tone: 'danger' },
  CANCELED: { label: 'Cancelado', tone: 'neutral' },
};
const WAIT_LABEL: Record<string, string> = {
  payment: 'o pagamento',
  reply: 'a resposta do contato',
  delay: 'um prazo',
};

function NewFlow({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const m = useFlowMutation<{ flow: { id: string } }>();
  const [name, setName] = useState('');
  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title="Novo fluxo"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            loading={m.isPending}
            disabled={name.trim().length < 2}
            onClick={() =>
              m.mutate(
                { path: '/flows', json: { name } },
                { onSuccess: (r) => router.push(`/fluxos/${r.flow.id}`) },
              )
            }
          >
            Criar e editar
          </Button>
        </>
      }
    >
      <Field label="Nome do fluxo" htmlFor="fl-name">
        <Input id="fl-name" value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      {m.error && (
        <div className="mt-3">
          <Alert tone="danger">{(m.error as Error).message}</Alert>
        </div>
      )}
    </Modal>
  );
}

function RunDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useFlowRun(id);
  const cancel = useFlowMutation();
  const d = q.data;
  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title="Execução do fluxo"
      className="max-w-xl"
    >
      {!d ? (
        <Spinner />
      ) : (
        <div className="max-h-[70vh] space-y-3 overflow-y-auto pr-1 text-sm">
          <div className="flex items-center gap-2">
            <Badge tone={RUN_STATUS[d.run.status].tone} dot>
              {RUN_STATUS[d.run.status].label}
            </Badge>
            <span className="text-fg">{d.run.flowName}</span>
          </div>
          {d.run.error && <Alert tone="danger">{d.run.error}</Alert>}
          {!!Object.keys(d.run.variables).length && (
            <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
              {Object.entries(d.run.variables).map(([k, v]) => (
                <div key={k}>
                  <dt className="text-xs text-subtle">{k}</dt>
                  <dd className="break-all text-fg">{String(v ?? '—')}</dd>
                </div>
              ))}
            </dl>
          )}
          {d.run.transactionId && (
            <Link href="/pagamentos" className="text-xs text-accent hover:underline">
              Ver em Pagamentos → Transações
            </Link>
          )}
          <ul className="space-y-1">
            {d.steps.map((s) => (
              <li key={s.id} className="flex justify-between gap-3 text-xs">
                <span className={s.outcome === 'error' ? 'text-danger' : 'text-fg'}>
                  {s.pc + 1}. {s.type} — {s.outcome}
                </span>
                <span className="shrink-0 text-subtle">{formatDateTime(s.createdAt)}</span>
              </li>
            ))}
          </ul>
          {(d.run.status === 'RUNNING' || d.run.status === 'WAITING') && (
            <Button
              variant="secondary"
              loading={cancel.isPending}
              onClick={() => cancel.mutate({ path: `/flow-runs/${id}/cancel` })}
            >
              Cancelar execução
            </Button>
          )}
        </div>
      )}
    </Modal>
  );
}

export default function FlowsPage() {
  const flows = useFlows();
  const runs = useFlowRuns({});
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const items = flows.data?.items ?? [];

  return (
    <div className="space-y-6">
      <Alert tone="info">
        O contato que escreve uma palavra-chave entra no fluxo e a IA não responde enquanto ele
        estiver em andamento. A entrega só acontece depois que o provedor confirma o pagamento.
      </Alert>
      <div className="flex justify-end">
        <Button onClick={() => setAdding(true)}>
          <Plus className="h-4 w-4" /> Novo fluxo
        </Button>
      </div>
      {flows.isLoading ? (
        <Spinner />
      ) : !items.length ? (
        <EmptyState
          title="Nenhum fluxo ainda"
          description="Crie um fluxo de venda: pergunta o e-mail, gera o PIX, espera o pagamento e libera o conteúdo."
        />
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {items.map((f) => {
            const st = FLOW_STATUS[f.status]!;
            return (
              <Link key={f.id} href={`/fluxos/${f.id}`}>
                <Card className="space-y-2 p-4 transition-colors hover:border-accent/50">
                  <div className="flex items-center gap-2">
                    <Workflow className="h-4 w-4 text-muted" />
                    <span className="font-medium text-fg">{f.name}</span>
                    <Badge tone={st.tone} dot>
                      {st.label}
                    </Badge>
                  </div>
                  <p className="text-xs text-subtle">
                    {f.triggerType === 'KEYWORD'
                      ? `Palavras-chave: ${f.keywords.join(', ') || '—'}`
                      : f.triggerType === 'ANY'
                        ? 'Qualquer mensagem'
                        : 'Início manual'}{' '}
                    ·{' '}
                    {
                      f.definition.nodes.filter((n) => n.type !== 'start' && n.type !== 'note')
                        .length
                    }{' '}
                    bloco(s)
                  </p>
                  <p className="text-xs text-subtle">
                    Em andamento: {(f.runs?.RUNNING ?? 0) + (f.runs?.WAITING ?? 0)} · Concluídos:{' '}
                    {f.runs?.COMPLETED ?? 0} · Falhas: {f.runs?.FAILED ?? 0}
                  </p>
                  {!!f.problems.length && f.status !== 'DRAFT' && (
                    <p className="text-xs text-danger">{f.problems[0]!.message}</p>
                  )}
                </Card>
              </Link>
            );
          })}
        </div>
      )}

      <div>
        <h2 className="mb-2 text-sm font-semibold text-fg">Execuções recentes</h2>
        {!runs.data?.items.length ? (
          <p className="text-sm text-subtle">Nenhuma execução ainda.</p>
        ) : (
          <Card className="overflow-x-auto">
            <Table>
              <THead>
                <TR>
                  <TH>Início</TH>
                  <TH>Fluxo</TH>
                  <TH>Contato</TH>
                  <TH>Status</TH>
                </TR>
              </THead>
              <TBody>
                {runs.data.items.map((r) => (
                  <TR key={r.id} className="cursor-pointer" onClick={() => setOpen(r.id)}>
                    <TD className="whitespace-nowrap text-xs text-muted">
                      {formatDateTime(r.startedAt)}
                    </TD>
                    <TD>{r.flowName}</TD>
                    <TD>{r.contact ?? '—'}</TD>
                    <TD>
                      <Badge tone={RUN_STATUS[r.status].tone} dot>
                        {RUN_STATUS[r.status].label}
                        {r.status === 'WAITING' && r.waitKind
                          ? ` ${WAIT_LABEL[r.waitKind] ?? ''}`
                          : ''}
                      </Badge>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </Card>
        )}
      </div>
      {adding && <NewFlow onClose={() => setAdding(false)} />}
      {open && <RunDetail id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}
