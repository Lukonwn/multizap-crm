import type { PaymentEngine, ChargeRequest } from './engine/engine';
import { EngineError } from './engine/errors';
import { pixQrPng } from './qr';
import type { PaymentStatusValue } from './types';

/**
 * Os 6 blocos de pagamento do Flow Builder, como serviços com contrato fixo. O MultiZap ainda não tem
 * um editor de fluxos: quando existir, cada bloco chama a função correspondente com as variáveis já
 * resolvidas e usa as saídas abaixo. Hoje os entregáveis pagos do MultiZap AI usam o mesmo motor.
 */

// ── Bloco 1: Criar cobrança ─────────────────────────────────────────────────

export interface ChargeBlockOutput {
  /** ID da transação no provedor. */
  transactionId: string | null;
  /** ID interno do MultiZap. */
  internalId: string;
  identifier: string;
  amount: number;
  status: PaymentStatusValue;
  paymentMethod: string;
  pixCode: string | null;
  pixImage: string | null;
  expiresAt: string | null;
}

export async function runCreateChargeBlock(
  engine: PaymentEngine,
  request: ChargeRequest,
): Promise<ChargeBlockOutput> {
  const tx = await engine.createCharge(request);
  const pix = (tx.paymentData ?? {}) as {
    code?: string;
    imageUrl?: string | null;
    expiresAt?: string | null;
  };
  return {
    transactionId: tx.externalTransactionId,
    internalId: tx.id,
    identifier: tx.externalIdentifier,
    amount: tx.amountCents / 100,
    status: tx.status as PaymentStatusValue,
    paymentMethod: tx.method,
    pixCode: pix.code ?? null,
    pixImage: pix.imageUrl ?? null,
    expiresAt: pix.expiresAt ?? null,
  };
}

// ── Bloco 2: Enviar pagamento ───────────────────────────────────────────────

/** Quem entrega a mensagem: no MultiZap, o mecanismo de envio já existente (Central/gateway). */
export interface PaymentSender {
  sendImage(conversationId: string, png: Buffer, caption: string): Promise<void>;
  sendText(conversationId: string, text: string): Promise<void>;
}

export interface SendPaymentOptions {
  includeQr?: boolean;
  includeCode?: boolean;
  includeAmount?: boolean;
  includeProduct?: boolean;
  instructions?: string | null;
}

const brl = (cents: number) =>
  (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/** Textos do envio: legenda do QR e mensagem do "copia e cola" (só o que foi pedido). */
export function buildPaymentMessages(
  tx: { amountCents: number; productName: string | null; paymentData: unknown },
  o: SendPaymentOptions = {},
) {
  const pix = (tx.paymentData ?? {}) as { code?: string };
  const lines: string[] = [];
  if (o.includeProduct !== false && tx.productName) lines.push(`*${tx.productName}*`);
  if (o.includeAmount !== false) lines.push(`Valor: ${brl(tx.amountCents)}`);
  if (o.instructions) lines.push(o.instructions);
  else lines.push('Pague pelo PIX. A confirmação é automática.');
  return {
    caption: lines.join('\n'),
    code: o.includeCode !== false && pix.code ? pix.code : null,
    qrSource: o.includeQr !== false && pix.code ? pix.code : null,
  };
}

export async function runSendPaymentBlock(
  engine: PaymentEngine,
  sender: PaymentSender,
  input: { transactionId: string; conversationId: string } & SendPaymentOptions,
) {
  const tx = await engine.getTransaction(input.transactionId);
  if (tx.status !== 'PENDING')
    throw new EngineError('NOT_FOUND', 'Só uma cobrança pendente pode ser enviada ao cliente.');
  const m = buildPaymentMessages(tx, input);
  if (m.qrSource)
    await sender.sendImage(input.conversationId, await pixQrPng(m.qrSource), m.caption);
  else await sender.sendText(input.conversationId, m.caption);
  if (m.code) await sender.sendText(input.conversationId, m.code);
  await engine.db.paymentTransactionEvent.create({
    data: {
      transactionId: tx.id,
      type: 'PAYMENT_SENT',
      details: { conversationId: input.conversationId },
    },
  });
}

// ── Bloco 3: Aguardar pagamento ─────────────────────────────────────────────

export async function runWaitForPaymentBlock(
  engine: PaymentEngine,
  input: {
    transactionId: string;
    resumeKey: string;
    timeoutSeconds?: number | null;
    context?: Record<string, unknown>;
  },
) {
  const { wait, resolved } = await engine.createWait({
    ...input,
    context: (input.context ?? {}) as never,
  });
  return { waitId: wait.id, resolved, outcome: wait.outcome };
}

// ── Bloco 4: Condição de pagamento ──────────────────────────────────────────

export function paymentConditionBlock(
  status: PaymentStatusValue,
  expected: PaymentStatusValue | PaymentStatusValue[],
): boolean {
  return (Array.isArray(expected) ? expected : [expected]).includes(status);
}

// ── Bloco 5: Liberar conteúdo ───────────────────────────────────────────────

/**
 * Libera o conteúdo SOMENTE se o pagamento está confirmado (lido do banco na hora) e uma única vez por
 * (transação, conteúdo). Se a entrega falhar, o registro é desfeito e pode ser tentada de novo.
 */
export async function runReleaseContentBlock(
  engine: PaymentEngine,
  input: { transactionId: string; contentKey: string; release: () => Promise<void> },
): Promise<{ released: boolean; reason?: 'DUPLICATE' }> {
  const tx = await engine.db.paymentTransaction.findUniqueOrThrow({
    where: { id: input.transactionId },
  });
  if (tx.status !== 'COMPLETED')
    throw new EngineError(
      'NOT_REFUNDABLE',
      'O conteúdo só é liberado depois da confirmação do pagamento.',
    );
  let id: string;
  try {
    id = (
      await engine.db.paymentRelease.create({
        data: { transactionId: tx.id, contentKey: input.contentKey },
      })
    ).id;
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2002')
      return { released: false, reason: 'DUPLICATE' };
    throw err;
  }
  try {
    await input.release();
  } catch (err) {
    await engine.db.paymentRelease.delete({ where: { id } }).catch(() => undefined);
    throw err;
  }
  await engine.db.paymentTransactionEvent.create({
    data: {
      transactionId: tx.id,
      type: 'CONTENT_RELEASED',
      details: { contentKey: input.contentKey },
    },
  });
  return { released: true };
}

// ── Bloco 6: Pós-venda ──────────────────────────────────────────────────────

/** Executa as ações de pós-venda (mensagem, etiqueta, outro fluxo, atendimento…), cada uma uma só vez. */
export async function runPostSaleBlock(
  engine: PaymentEngine,
  input: { transactionId: string; actions: { key: string; run: () => Promise<void> }[] },
) {
  const results: Record<string, 'done' | 'skipped'> = {};
  for (const a of input.actions) {
    const r = await runReleaseContentBlock(engine, {
      transactionId: input.transactionId,
      contentKey: `postsale:${a.key}`,
      release: a.run,
    });
    results[a.key] = r.released ? 'done' : 'skipped';
  }
  return results;
}
