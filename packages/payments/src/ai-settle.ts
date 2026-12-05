import { confirmPayment, type PrismaClient } from '@multizap/database';
import type { PaymentTransaction } from '@multizap/database';

/** Chamado depois de confirmar: manda o gateway entregar o item (cada processo usa a sua fila). */
export type DispatchDelivery = (accountId: string, deliveryId: string) => Promise<void>;

export interface SettleResult {
  outcome: 'confirmed' | 'canceled' | 'ignored' | 'amount_mismatch';
  deliveryId?: string;
}

/**
 * Liga a cobrança do módulo de pagamentos ao pedido do MultiZap AI.
 * - Transação PAGA (COMPLETED) e valor igual ou maior que o do pedido → confirma o pagamento e libera a
 *   entrega (a liberação em si segue as regras do item: aprovação automática ou manual).
 * - Expirada/cancelada/falha → cancela o pedido (nada é entregue).
 * - Qualquer outro status (pendente, reembolsado…) não libera nada.
 * É seguro repetir: `confirmPayment` só confirma uma vez.
 */
export async function settleAiPayment(
  db: PrismaClient,
  tx: Pick<PaymentTransaction, 'id' | 'status' | 'amountCents' | 'externalTransactionId'>,
  dispatch?: DispatchDelivery,
): Promise<SettleResult> {
  const payment = await db.aiPayment.findUnique({
    where: { paymentTransactionId: tx.id },
    include: { delivery: { include: { conversation: { select: { accountId: true } } } } },
  });
  if (!payment) return { outcome: 'ignored' };
  const accountId = payment.delivery.conversation.accountId;

  if (tx.status === 'EXPIRED' || tx.status === 'CANCELED' || tx.status === 'FAILED') {
    const done = await db.aiPayment.updateMany({
      where: { id: payment.id, status: 'PENDING' },
      data: {
        status: 'CANCELED',
        note: `Cobrança ${tx.status === 'EXPIRED' ? 'expirada' : 'não concluída'}.`,
      },
    });
    if (done.count)
      await db.aiDelivery.updateMany({
        where: { id: payment.deliveryId, status: 'AWAITING_PAYMENT' },
        data: {
          status: 'CANCELED',
          reason: 'Pagamento não concluído (cobrança expirada ou cancelada).',
        },
      });
    return { outcome: done.count ? 'canceled' : 'ignored', deliveryId: payment.deliveryId };
  }
  if (tx.status !== 'COMPLETED') return { outcome: 'ignored' };
  if (tx.amountCents < payment.amountCents)
    return { outcome: 'amount_mismatch', deliveryId: payment.deliveryId };

  const r = await confirmPayment(db, {
    paymentId: payment.id,
    by: 'webhook',
    externalId: `gateway:${tx.id}`,
    note: `Confirmado pelo gateway (${tx.externalTransactionId ?? tx.id}).`,
  });
  if (!r.ok) return { outcome: 'ignored', deliveryId: payment.deliveryId };
  if (r.dispatch && dispatch) await dispatch(accountId, payment.deliveryId);
  return { outcome: 'confirmed', deliveryId: payment.deliveryId };
}

/** Rede de segurança: pedidos cuja cobrança já está resolvida, mas cujo aviso se perdeu. */
export async function sweepAiPayments(
  db: PrismaClient,
  dispatch?: DispatchDelivery,
  limit = 50,
): Promise<number> {
  const pending = await db.aiPayment.findMany({
    where: {
      status: 'PENDING',
      paymentTransactionId: { not: null },
    },
    take: limit,
    orderBy: { createdAt: 'asc' },
  });
  let n = 0;
  for (const p of pending) {
    const tx = await db.paymentTransaction.findUnique({ where: { id: p.paymentTransactionId! } });
    if (!tx || tx.status === 'PENDING' || tx.status === 'CREATING') continue;
    const r = await settleAiPayment(db, tx, dispatch);
    if (r.outcome === 'confirmed' || r.outcome === 'canceled') n++;
  }
  return n;
}
