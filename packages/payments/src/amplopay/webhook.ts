import { z } from 'zod';
import { PaymentError, type ParsedWebhook, type PaymentStatusValue } from '../types';

const envelope = z
  .object({ event: z.string().min(1).max(80), token: z.string().min(1).max(200) })
  .passthrough();

const transactionPart = z
  .object({
    id: z.string().min(1).max(100),
    identifier: z.string().max(200).nullish(),
    status: z.string().max(40).nullish(),
    payedAt: z.string().nullish(),
  })
  .passthrough();

const refundPart = z
  .object({
    id: z.string().min(1).max(100),
    status: z.string().max(40).nullish(),
    amountRequested: z.number().nullish(),
    amountReceived: z.number().nullish(),
    rejectedReason: z.string().max(500).nullish(),
  })
  .passthrough();

/** Eventos de transação documentados → status interno. TRANSACTION_CREATED não muda o status. */
const TRANSACTION_EVENTS: Record<string, PaymentStatusValue | null> = {
  TRANSACTION_CREATED: null,
  TRANSACTION_PAID: 'COMPLETED',
  TRANSACTION_CANCELED: 'CANCELED',
  TRANSACTION_REFUNDED: 'REFUNDED',
  TRANSACTION_CHARGED_BACK: 'CHARGED_BACK',
};

const REFUND_EVENTS: Record<string, 'PENDING' | 'COMPLETED' | 'CANCELED'> = {
  REFUND_CREATED: 'PENDING',
  REFUND_APPROVED_BY_PRODUCER: 'PENDING',
  REFUND_APPROVED_BY_COMPANY: 'PENDING',
  REFUND_COMPLETED: 'COMPLETED',
  REFUND_REJECTED: 'CANCELED',
};

const cents = (v: number | null | undefined) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) : null;

const date = (v: string | null | undefined) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * Cópia segura do aviso: sem token, cliente (nome, e-mail, telefone, documentos, endereço),
 * dados do pagador/recebedor, rastreamento e links de checkout.
 */
function redact(body: Record<string, unknown>): Record<string, unknown> {
  const pick = (o: unknown, keys: string[]) => {
    if (!o || typeof o !== 'object') return undefined;
    const src = o as Record<string, unknown>;
    return Object.fromEntries(keys.filter((k) => k in src).map((k) => [k, src[k]]));
  };
  return {
    event: body.event,
    transaction: pick(body.transaction, [
      'id',
      'identifier',
      'status',
      'paymentMethod',
      'amount',
      'currency',
      'createdAt',
      'payedAt',
    ]),
    refund: pick(body.refund, [
      'id',
      'type',
      'method',
      'status',
      'allowStatus',
      'producerAllowStatus',
      'amountRequested',
      'amountReceived',
      'reason',
      'rejectedReason',
      'origin',
    ]),
  };
}

/**
 * Valida o formato do aviso da AmploPay e o traduz. NÃO valida o token (quem chama compara com o
 * token esperado da integração/pedido, antes de qualquer efeito).
 */
export function parseAmploPayWebhook(raw: unknown): ParsedWebhook {
  const env = envelope.safeParse(raw);
  if (!env.success)
    throw new PaymentError('INVALID_DATA', 'Aviso inválido: faltam "event" e "token".');
  const body = env.data as Record<string, unknown> & { event: string; token: string };
  const base = { event: body.event, token: body.token, redacted: redact(body) };

  if (body.event in TRANSACTION_EVENTS) {
    const t = transactionPart.safeParse(body.transaction);
    if (!t.success) throw new PaymentError('INVALID_DATA', 'Aviso inválido: transação ausente.');
    return {
      ...base,
      kind: 'transaction',
      externalTransactionId: t.data.id,
      externalIdentifier: t.data.identifier ?? null,
      newStatus: TRANSACTION_EVENTS[body.event]!,
      paidAt: body.event === 'TRANSACTION_PAID' ? (date(t.data.payedAt) ?? new Date()) : null,
      refund: null,
      dedupeKey: `${body.event}:${t.data.id}`,
    };
  }

  if (body.event in REFUND_EVENTS) {
    const r = refundPart.safeParse(body.refund);
    const t = transactionPart.safeParse(body.transaction);
    if (!r.success || !t.success)
      throw new PaymentError('INVALID_DATA', 'Aviso inválido: reembolso ou transação ausente.');
    return {
      ...base,
      kind: 'refund',
      externalTransactionId: t.data.id,
      externalIdentifier: t.data.identifier ?? null,
      newStatus: null,
      paidAt: null,
      refund: {
        externalRefundId: r.data.id,
        status: REFUND_EVENTS[body.event]!,
        amountCents: cents(r.data.amountReceived) ?? cents(r.data.amountRequested),
        rejectedReason: r.data.rejectedReason ?? null,
      },
      dedupeKey: `${body.event}:${r.data.id}`,
    };
  }

  // Eventos que o MultiZap não usa (sessões de checkout, assinaturas, transferências, chargeback/MED).
  const t = transactionPart.safeParse(body.transaction);
  return {
    ...base,
    kind: 'other',
    externalTransactionId: t.success ? t.data.id : null,
    externalIdentifier: t.success ? (t.data.identifier ?? null) : null,
    newStatus: null,
    paidAt: null,
    refund: null,
    dedupeKey: `${body.event}:${t.success ? t.data.id : 'x'}`,
  };
}
