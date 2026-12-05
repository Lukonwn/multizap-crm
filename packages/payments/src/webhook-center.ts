import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '@multizap/database';
import { accountWebhookAad } from './gateway-manager';
import { EngineError } from './engine/errors';
import { PaymentEngine, txWebhookAad } from './engine/engine';
import { getAdapter } from './registry';
import { PaymentError, type ParsedWebhook } from './types';

export interface WebhookResult {
  httpStatus: number;
  body: { ok: boolean; message?: string };
}

/** Comparação em tempo constante (hash de tamanho fixo, para não vazar o tamanho do token). */
export function safeTokenEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Webhook Center: recebe o aviso de uma conta, valida o formato e a autenticidade (token do pedido
 * ou da conta) ANTES de qualquer efeito, grava o evento antes de responder sucesso, evita duplicidade
 * e só então atualiza a transação (que retoma esperas e avisa os ouvintes). Nada sensível é logado.
 */
export async function processWebhook(
  engine: PaymentEngine,
  accountId: string,
  body: unknown,
): Promise<WebhookResult> {
  const db = engine.db;
  const account = await db.paymentGatewayAccount.findUnique({
    where: { id: accountId },
    include: { gateway: true },
  });
  const adapter = account ? getAdapter(account.gateway.code) : undefined;
  if (!account || !adapter)
    return { httpStatus: 404, body: { ok: false, message: 'Integração não encontrada.' } };

  const record = (
    data: Omit<Prisma.PaymentWebhookEventUncheckedCreateInput, 'gatewayAccountId' | 'dedupeKey'> & {
      dedupeKey?: string;
    },
  ) =>
    db.paymentWebhookEvent.create({
      data: {
        gatewayAccountId: account.id,
        dedupeKey: data.dedupeKey ?? `rejected:${randomUUID()}`,
        ...data,
      },
    });

  // 1) Formato.
  let parsed: ParsedWebhook;
  try {
    parsed = adapter.parseWebhook(body);
  } catch (err) {
    await record({
      eventType: 'INVALID',
      validation: 'INVALID_PAYLOAD',
      processing: 'IGNORED',
      error: err instanceof PaymentError ? err.message.slice(0, 200) : 'Aviso inválido.',
      processedAt: new Date(),
    });
    return { httpStatus: 400, body: { ok: false, message: 'Aviso inválido.' } };
  }

  // 2) Transação (pelo id do provedor ou pelo identificador nosso, que existe desde antes da chamada).
  const tx =
    (parsed.externalTransactionId
      ? await db.paymentTransaction.findFirst({
          where: {
            gatewayAccountId: account.id,
            externalTransactionId: parsed.externalTransactionId,
          },
        })
      : null) ??
    (parsed.externalIdentifier
      ? await db.paymentTransaction.findFirst({
          where: { gatewayAccountId: account.id, externalIdentifier: parsed.externalIdentifier },
        })
      : null);

  // 3) Autenticidade: token exclusivo do pedido, ou o token da conta (se configurado).
  const expected: string[] = [];
  if (tx?.webhookTokenEnc) {
    try {
      expected.push(
        engine.cipher
          .decrypt(Buffer.from(tx.webhookTokenEnc), txWebhookAad(tx.id))
          .toString('utf8'),
      );
    } catch {
      /* ilegível: cai para o token da conta */
    }
  }
  const accountToken = engine.manager.accountWebhookToken(account);
  if (accountToken) expected.push(accountToken);

  if (!tx) {
    await record({
      eventType: parsed.event,
      externalId: parsed.externalTransactionId,
      validation: 'UNKNOWN_TRANSACTION',
      processing: 'IGNORED',
      payload: parsed.redacted as Prisma.InputJsonValue,
      processedAt: new Date(),
    });
    // 200 para eventos que o sistema não usa; 404 para os de pagamento sem pedido correspondente.
    return parsed.kind === 'other'
      ? { httpStatus: 200, body: { ok: true } }
      : { httpStatus: 404, body: { ok: false, message: 'Transação desconhecida.' } };
  }

  if (!expected.length) {
    // O pedido ainda está sendo criado (o aviso chegou antes da resposta do provedor): peça novo envio.
    return { httpStatus: 503, body: { ok: false, message: 'Tente novamente em instantes.' } };
  }
  if (!expected.some((t) => safeTokenEqual(parsed.token, t))) {
    await record({
      eventType: parsed.event,
      externalId: parsed.externalTransactionId,
      transactionId: tx.id,
      validation: 'INVALID_TOKEN',
      processing: 'IGNORED',
      error: 'Token inválido.',
      processedAt: new Date(),
    });
    engine.logger('Aviso de pagamento recusado (token inválido)', { accountId: account.id });
    return { httpStatus: 401, body: { ok: false, message: 'Não autorizado.' } };
  }

  // 4) Persiste ANTES de agir (idempotência pelo dedupeKey).
  let eventId: string;
  try {
    const created = await record({
      eventType: parsed.event,
      externalId: parsed.externalTransactionId,
      transactionId: tx.id,
      dedupeKey: parsed.dedupeKey,
      validation: 'VALID',
      processing: 'RECEIVED',
      payload: parsed.redacted as Prisma.InputJsonValue,
    });
    eventId = created.id;
  } catch (err) {
    if ((err as { code?: string })?.code !== 'P2002') throw err;
    const prev = await db.paymentWebhookEvent.findUniqueOrThrow({
      where: {
        gatewayAccountId_dedupeKey: { gatewayAccountId: account.id, dedupeKey: parsed.dedupeKey },
      },
    });
    // Já tratado: confirma sem repetir. Se a tentativa anterior caiu no meio, reprocessa.
    if (
      prev.processing === 'PROCESSED' ||
      prev.processing === 'IGNORED' ||
      prev.processing === 'DUPLICATE'
    )
      return { httpStatus: 200, body: { ok: true, message: 'Aviso já processado.' } };
    eventId = prev.id;
  }

  const finish = (processing: 'PROCESSED' | 'IGNORED' | 'FAILED', error?: string) =>
    db.paymentWebhookEvent.update({
      where: { id: eventId },
      data: { processing, processedAt: new Date(), error: error?.slice(0, 300) ?? null },
    });

  // 5) Efeitos.
  try {
    if (!tx.externalTransactionId && parsed.externalTransactionId)
      await db.paymentTransaction.update({
        where: { id: tx.id },
        data: { externalTransactionId: parsed.externalTransactionId },
      });

    if (parsed.kind === 'transaction' && parsed.newStatus) {
      if (parsed.newStatus === 'COMPLETED') {
        // Confirma na API antes de liberar qualquer coisa. Se a API responder outro status, não
        // marca como pago; se estiver fora do ar, vale o aviso (já autenticado pelo token do pedido).
        const verdict = await verifyPaid(
          engine,
          account,
          adapter,
          tx.externalTransactionId ?? parsed.externalTransactionId,
          tx.externalIdentifier,
        );
        if (verdict === 'NOT_PAID') {
          await finish('FAILED', 'A consulta ao provedor não confirmou o pagamento.');
          engine.logger('Aviso de pago divergente da consulta', { transactionId: tx.id });
          return { httpStatus: 200, body: { ok: true, message: 'Aguardando confirmação.' } };
        }
      }
      await engine.applyStatus(tx.id, parsed.newStatus, {
        source: 'webhook',
        paidAt: parsed.paidAt,
      });
      await finish('PROCESSED');
    } else if (parsed.kind === 'refund' && parsed.refund) {
      await engine.applyRefundEvent(tx, parsed.refund);
      await finish('PROCESSED');
    } else {
      await finish('IGNORED');
    }
    await db.paymentGatewayAccount.update({
      where: { id: account.id },
      data: { lastActivityAt: new Date() },
    });
    return { httpStatus: 200, body: { ok: true } };
  } catch (err) {
    await finish(
      'FAILED',
      err instanceof EngineError || err instanceof PaymentError
        ? err.message
        : 'Falha ao processar.',
    );
    engine.logger('Aviso de pagamento não processado', { transactionId: tx.id });
    // 500: o provedor tenta de novo e o dedupeKey impede dupla aplicação.
    return { httpStatus: 500, body: { ok: false, message: 'Falha ao processar.' } };
  }
}

async function verifyPaid(
  engine: PaymentEngine,
  account: Parameters<PaymentEngine['manager']['loadCredentials']>[0],
  adapter: NonNullable<ReturnType<typeof getAdapter>>,
  externalTransactionId: string | null,
  identifier: string,
): Promise<'PAID' | 'NOT_PAID' | 'UNKNOWN'> {
  try {
    const snap = await adapter.getTransaction(engine.manager.loadCredentials(account), {
      externalTransactionId: externalTransactionId ?? undefined,
      identifier: externalTransactionId ? undefined : identifier,
    });
    return snap.status === 'COMPLETED' ? 'PAID' : 'NOT_PAID';
  } catch {
    return 'UNKNOWN';
  }
}

export { accountWebhookAad };
