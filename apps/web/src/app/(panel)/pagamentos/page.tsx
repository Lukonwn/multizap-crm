'use client';
import { useState } from 'react';
import { CheckCircle2, Clock, RotateCcw, Search, Undo2, Wallet, XCircle } from 'lucide-react';
import {
  PAYMENT_REFUND_STATUS_LABEL,
  PAYMENT_STATUS_LABEL,
  formatBRL,
  type PaymentStatusKey,
  type PaymentTransactionDTO,
} from '@multizap/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Modal,
  Select,
  Spinner,
  StatCard,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Table,
  type Tone,
} from '@multizap/ui';
import { formatDateTime } from '@/lib/format';
import {
  useGateways,
  usePaymentMutation,
  usePaymentSummary,
  useTransaction,
  useTransactions,
  type TxFilters,
} from '@/lib/payments';
import { Textarea } from '@/components/ai/textarea';

const TONE: Record<PaymentStatusKey, Tone> = {
  CREATING: 'neutral',
  PENDING: 'warning',
  COMPLETED: 'success',
  FAILED: 'danger',
  REFUNDED: 'info',
  CHARGED_BACK: 'danger',
  EXPIRED: 'neutral',
  CANCELED: 'neutral',
};
const SOURCE_LABEL: Record<string, string> = {
  ai_delivery: 'MultiZap AI',
  flow: 'Fluxo',
  manual: 'Manual',
};
const EVENT_LABEL: Record<string, string> = {
  CREATING: 'Cobrança iniciada',
  CHARGE_CREATED: 'Cobrança criada no provedor',
  CHARGE_REFUSED: 'Cobrança recusada pelo provedor',
  CHARGE_ERROR: 'Erro ao criar a cobrança',
  STATUS_CHANGED: 'Status alterado',
  RECONCILED: 'Conferido no provedor',
  RECONCILE_NOT_FOUND: 'Provedor não encontrou a cobrança',
  REFUND_REQUESTED: 'Reembolso solicitado',
  REFUND_UPDATED: 'Reembolso atualizado',
  REFUND_ERROR: 'Erro no reembolso',
  WAIT_RESUMED: 'Fluxo retomado',
  PAYMENT_SENT: 'Pagamento enviado ao cliente',
  CONTENT_RELEASED: 'Conteúdo liberado',
};

function StatusBadge({ status }: { status: PaymentStatusKey }) {
  return (
    <Badge tone={TONE[status]} dot>
      {PAYMENT_STATUS_LABEL[status]}
    </Badge>
  );
}

function RefundModal({ tx, onClose }: { tx: PaymentTransactionDTO; onClose: () => void }) {
  const m = usePaymentMutation();
  const [reason, setReason] = useState('');
  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title="Reembolsar transação"
      description={`${formatBRL(tx.amountCents)} — o pedido de reembolso vai ao provedor; o status só muda quando ele concluir.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            loading={m.isPending}
            disabled={reason.trim().length < 3}
            onClick={() =>
              m.mutate(
                { path: `/payments/transactions/${tx.id}/refund`, json: { reason } },
                { onSuccess: onClose },
              )
            }
          >
            Solicitar reembolso
          </Button>
        </>
      }
    >
      <Field label="Motivo" htmlFor="rf-reason">
        <Textarea
          id="rf-reason"
          rows={3}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>
      {m.error && (
        <div className="mt-3">
          <Alert tone="danger">{(m.error as Error).message}</Alert>
        </div>
      )}
    </Modal>
  );
}

function Detail({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useTransaction(id);
  const rec = usePaymentMutation();
  const [refund, setRefund] = useState(false);
  const d = q.data;
  const t = d?.transaction;
  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title="Detalhes da transação"
      description={t ? `${t.gatewayName} · ${t.accountName}` : undefined}
      className="max-w-2xl"
    >
      {!t || !d ? (
        <Spinner />
      ) : (
        <div className="max-h-[70vh] space-y-4 overflow-y-auto pr-1 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={t.status} />
            <span className="text-lg font-semibold text-fg">{formatBRL(t.amountCents)}</span>
            <span className="text-subtle">{t.method}</span>
          </div>
          <dl className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
            {(
              [
                ['Cliente', t.customer.name],
                ['E-mail', t.customer.email],
                ['Telefone', t.customer.phone],
                ['Produto', t.productName],
                ['Origem', SOURCE_LABEL[t.sourceType] ?? t.sourceType],
                ['Id no provedor', t.externalTransactionId],
                ['Identificador', t.externalIdentifier],
                ['Taxa', t.feeCents !== null ? formatBRL(t.feeCents) : null],
                ['Criada em', formatDateTime(t.createdAt)],
                ['Paga em', t.paidAt ? formatDateTime(t.paidAt) : null],
                ['Expira em', t.expiresAt ? formatDateTime(t.expiresAt) : null],
                [
                  'Escolha da conta',
                  t.selection?.mode
                    ? `${t.selection.mode === 'MANUAL' ? 'Manual' : 'Automática'} (${t.selection.reason})`
                    : null,
                ],
              ] as [string, string | null][]
            ).map(([k, v]) => (
              <div key={k}>
                <dt className="text-xs text-subtle">{k}</dt>
                <dd className="break-all text-fg">{v ?? '—'}</dd>
              </div>
            ))}
          </dl>
          {t.error && <Alert tone="danger">{t.error}</Alert>}
          {t.refund && (
            <Alert tone="info">
              Reembolso: {PAYMENT_REFUND_STATUS_LABEL[t.refund.status]} — {t.refund.reason}
            </Alert>
          )}
          {d.qrDataUrl && t.pix && (
            <div className="flex flex-col items-center gap-2 rounded-lg border border-border p-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={d.qrDataUrl} alt="QR Code PIX" className="h-44 w-44" />
              <code className="max-w-full break-all text-xs text-muted">{t.pix.code}</code>
            </div>
          )}
          <div>
            <h3 className="mb-1 text-xs font-medium uppercase text-subtle">Histórico</h3>
            <ul className="space-y-1">
              {d.events.map((e) => {
                const det = e.details as { from?: string; to?: string; message?: string };
                return (
                  <li key={e.id} className="flex justify-between gap-3 text-xs">
                    <span className="text-fg">
                      {EVENT_LABEL[e.type] ?? e.type}
                      {det.from && det.to ? ` (${det.from} → ${det.to})` : ''}
                      {det.message ? ` — ${det.message}` : ''}
                    </span>
                    <span className="shrink-0 text-subtle">{formatDateTime(e.createdAt)}</span>
                  </li>
                );
              })}
            </ul>
          </div>
          {!!d.webhooks.length && (
            <div>
              <h3 className="mb-1 text-xs font-medium uppercase text-subtle">Avisos recebidos</h3>
              <ul className="space-y-1">
                {d.webhooks.map((w) => (
                  <li key={w.id} className="flex justify-between gap-3 text-xs">
                    <span className="text-fg">
                      {w.eventType} · {w.validation === 'VALID' ? 'válido' : 'rejeitado'} ·{' '}
                      {w.processing.toLowerCase()}
                    </span>
                    <span className="shrink-0 text-subtle">{formatDateTime(w.receivedAt)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="flex flex-wrap gap-2 pt-1">
            <Button
              variant="secondary"
              loading={rec.isPending}
              onClick={() => rec.mutate({ path: `/payments/transactions/${t.id}/reconcile` })}
            >
              <RotateCcw className="h-4 w-4" /> Conferir no provedor
            </Button>
            {t.status === 'COMPLETED' && !t.refund && (
              <Button variant="secondary" onClick={() => setRefund(true)}>
                <Undo2 className="h-4 w-4" /> Reembolsar
              </Button>
            )}
          </div>
          {rec.error && <Alert tone="danger">{(rec.error as Error).message}</Alert>}
        </div>
      )}
      {refund && t && <RefundModal tx={t} onClose={() => setRefund(false)} />}
    </Modal>
  );
}

export default function TransactionsPage() {
  const [f, setF] = useState<TxFilters>({});
  const set = (p: Partial<TxFilters>) => setF((x) => ({ ...x, ...p }));
  const gw = useGateways();
  const list = useTransactions(f);
  const sum = usePaymentSummary(f);
  const [open, setOpen] = useState<string | null>(null);
  const items = list.data?.items ?? [];
  const s = sum.data;
  const pct = (v: number | null | undefined) =>
    v === null || v === undefined ? null : `${Math.round(v * 100)}%`;

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Total cobrado" icon={Wallet} value={s ? formatBRL(s.totalCents) : null} />
        <StatCard
          label="Aprovado"
          icon={CheckCircle2}
          tone="success"
          value={s ? formatBRL(s.approvedCents) : null}
          hint={s ? `${s.counts.COMPLETED} transação(ões)` : undefined}
        />
        <StatCard
          label="Pendentes"
          icon={Clock}
          tone="warning"
          value={s ? String(s.counts.PENDING) : null}
        />
        <StatCard
          label="Taxa de aprovação"
          icon={XCircle}
          tone="info"
          value={pct(s?.approvalRate)}
          hint={
            s
              ? `${s.counts.FAILED + s.counts.EXPIRED + s.counts.CANCELED} sem pagamento`
              : undefined
          }
        />
      </div>

      <Card className="p-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
          <div className="lg:col-span-2">
            <Field label="Buscar" htmlFor="tx-q">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-subtle" />
                <Input
                  id="tx-q"
                  className="pl-8"
                  placeholder="Cliente, e-mail, produto ou id…"
                  value={f.q ?? ''}
                  onChange={(e) => set({ q: e.target.value })}
                />
              </div>
            </Field>
          </div>
          <Field label="Status" htmlFor="tx-st">
            <Select
              id="tx-st"
              value={f.status ?? ''}
              onChange={(e) => set({ status: e.target.value })}
            >
              <option value="">Todos</option>
              {Object.entries(PAYMENT_STATUS_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Conta" htmlFor="tx-acc">
            <Select
              id="tx-acc"
              value={f.accountId ?? ''}
              onChange={(e) => set({ accountId: e.target.value })}
            >
              <option value="">Todas</option>
              {(gw.data?.accounts ?? []).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.gatewayName} · {a.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="De" htmlFor="tx-from">
            <Input
              id="tx-from"
              type="date"
              value={f.from?.slice(0, 10) ?? ''}
              onChange={(e) => set({ from: e.target.value ? `${e.target.value}T00:00:00` : '' })}
            />
          </Field>
          <Field label="Até" htmlFor="tx-to">
            <Input
              id="tx-to"
              type="date"
              value={f.to?.slice(0, 10) ?? ''}
              onChange={(e) => set({ to: e.target.value ? `${e.target.value}T23:59:59` : '' })}
            />
          </Field>
        </div>
      </Card>

      {list.isLoading ? (
        <Spinner />
      ) : !items.length ? (
        <EmptyState
          title="Nenhuma transação"
          description="As cobranças criadas pelos agentes, fluxos ou manualmente aparecem aqui."
        />
      ) : (
        <Card className="overflow-x-auto">
          <Table>
            <THead>
              <TR>
                <TH>Data</TH>
                <TH>Cliente</TH>
                <TH>Produto</TH>
                <TH>Gateway / conta</TH>
                <TH>Origem</TH>
                <TH className="text-right">Valor</TH>
                <TH>Status</TH>
              </TR>
            </THead>
            <TBody>
              {items.map((t) => (
                <TR key={t.id} className="cursor-pointer" onClick={() => setOpen(t.id)}>
                  <TD className="whitespace-nowrap text-xs text-muted">
                    {formatDateTime(t.createdAt)}
                  </TD>
                  <TD>{t.customer.name ?? '—'}</TD>
                  <TD className="max-w-48 truncate">{t.productName ?? '—'}</TD>
                  <TD className="text-xs text-muted">
                    {t.gatewayName} · {t.accountName}
                  </TD>
                  <TD className="text-xs text-muted">
                    {SOURCE_LABEL[t.sourceType] ?? t.sourceType}
                  </TD>
                  <TD className="text-right tabular-nums">{formatBRL(t.amountCents)}</TD>
                  <TD>
                    <StatusBadge status={t.status} />
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </Card>
      )}
      {open && <Detail id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}
