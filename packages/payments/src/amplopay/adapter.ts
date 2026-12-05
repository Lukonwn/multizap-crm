import { z } from 'zod';
import {
  PaymentError,
  type Capabilities,
  type CreateChargeInput,
  type CreateChargeResult,
  type Credentials,
  type PaymentAdapter,
  type PaymentStatusValue,
  type RefundInput,
  type RefundResult,
  type TransactionSnapshot,
} from '../types';
import { AmploPayClient, type AmploPayClientOptions } from './client';
import { parseAmploPayWebhook } from './webhook';

/** Status da transação na AmploPay (documentados) → status interno. */
const TX_STATUS: Record<string, PaymentStatusValue> = {
  PENDING: 'PENDING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  REFUNDED: 'REFUNDED',
  CHARGED_BACK: 'CHARGED_BACK',
  EXPIRED: 'EXPIRED',
};

export function normalizeAmploPayStatus(
  providerStatus: string | null | undefined,
): PaymentStatusValue {
  const s = TX_STATUS[String(providerStatus ?? '').toUpperCase()];
  if (!s)
    throw new PaymentError(
      'PROVIDER',
      `Status desconhecido da AmploPay: ${String(providerStatus).slice(0, 40)}.`,
    );
  return s;
}

const reais = (cents: number) => Number((cents / 100).toFixed(2));
const toCents = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) : null;
const toDate = (v: unknown) => {
  if (typeof v !== 'string' || !v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

const createResponse = z
  .object({
    transactionId: z.string().min(1),
    status: z.string(),
    transactionStatus: z.string().nullish(),
    webhookToken: z.string().nullish(),
    fee: z.number().nullish(),
    pix: z
      .object({
        code: z.string().nullish(),
        image: z.string().nullish(),
        expiresAt: z.string().nullish(),
      })
      .nullish(),
    details: z.string().nullish(),
    errorDescription: z.string().nullish(),
  })
  .passthrough();

const transactionResponse = z
  .object({
    id: z.string().min(1),
    clientIdentifier: z.string().nullish(),
    status: z.string(),
    amount: z.number().nullish(),
    payedAt: z.string().nullish(),
    refundedAt: z.string().nullish(),
    statusDescription: z.string().nullish(),
    errorDescription: z.string().nullish(),
  })
  .passthrough();

const refundResponse = z
  .object({
    id: z.string().min(1),
    status: z.enum(['PENDING', 'COMPLETED', 'CANCELED']),
    amount: z.number().nullish(),
  })
  .passthrough();

/**
 * Adaptador da AmploPay (https://app.amplopay.com/docs/v1). Só PIX nesta versão: cartão exige dados
 * de cartão e endereço (fora do escopo) e boleto não é necessário.
 */
export class AmploPayAdapter implements PaymentAdapter {
  readonly code = 'amplopay';
  readonly name = 'AmploPay';
  private readonly client: AmploPayClient;

  constructor(opts: AmploPayClientOptions = {}) {
    this.client = new AmploPayClient(opts);
  }

  getCapabilities(): Capabilities {
    return {
      methods: ['PIX'],
      operations: ['createCharge', 'getTransaction', 'refundTransaction', 'validateCredentials'],
    };
  }

  /**
   * A documentação lista "Testar credenciais" (GET) em /docs/v1/endpoint/producer/credentials, mas não
   * mostra o caminho da API nem o formato da resposta. Usamos o caminho que segue o padrão dos demais
   * endpoints (/producer/credentials) e só olhamos o código HTTP: 2xx = válidas, 401 = inválidas.
   */
  async validateCredentials(creds: Credentials): Promise<{ ok: boolean; message: string }> {
    try {
      await this.client.request(creds, 'GET', '/producer/credentials');
      return { ok: true, message: 'Credenciais válidas.' };
    } catch (err) {
      if (err instanceof PaymentError) {
        if (err.code === 'AUTH') return { ok: false, message: err.message };
        return { ok: false, message: `Não foi possível validar: ${err.message}` };
      }
      throw err;
    }
  }

  async createCharge(creds: Credentials, input: CreateChargeInput): Promise<CreateChargeResult> {
    if (input.method !== 'PIX')
      throw new PaymentError('NOT_SUPPORTED', 'A AmploPay deste módulo só cobra por PIX.');
    const price = reais(input.amountCents);
    const raw = await this.client.request<unknown>(creds, 'POST', '/pix/receive', {
      body: {
        identifier: input.identifier,
        amount: price,
        client: {
          name: input.customer.name,
          email: input.customer.email,
          ...(input.customer.phone && { phone: input.customer.phone }),
        },
        ...(input.product && {
          products: [{ id: input.product.id, name: input.product.name, quantity: 1, price }],
        }),
        metadata: { provider: 'multizap', orderId: input.identifier },
        callbackUrl: input.callbackUrl,
        // Token exclusivo deste pedido: o aviso de pagamento só vale se trouxer exatamente este valor.
        isStrictWebhookToken: true,
      },
    });
    const parsed = createResponse.safeParse(raw);
    if (!parsed.success)
      throw new PaymentError('PROVIDER', 'Resposta inesperada da AmploPay ao criar a cobrança.');
    const r = parsed.data;
    const failed = ['FAILED', 'REJECTED', 'CANCELED'].includes(r.status);
    if (failed)
      return {
        externalTransactionId: r.transactionId,
        status: 'FAILED',
        providerStatus: r.status,
        feeCents: toCents(r.fee),
        webhookToken: r.webhookToken ?? null,
        pix: null,
        details: r.details ?? null,
        errorDescription: r.errorDescription ?? 'A AmploPay recusou a cobrança.',
      };
    if (!r.pix?.code)
      throw new PaymentError('PROVIDER', 'A AmploPay não devolveu o código PIX da cobrança.');
    // Criar com sucesso NÃO é pagar: o máximo que a criação informa é "pendente".
    return {
      externalTransactionId: r.transactionId,
      status: 'PENDING',
      providerStatus: r.transactionStatus ?? r.status,
      feeCents: toCents(r.fee),
      webhookToken: r.webhookToken ?? null,
      pix: { code: r.pix.code, imageUrl: r.pix.image || null, expiresAt: toDate(r.pix.expiresAt) },
      details: r.details ?? null,
      errorDescription: null,
    };
  }

  async getTransaction(
    creds: Credentials,
    ref: { externalTransactionId?: string; identifier?: string },
  ): Promise<TransactionSnapshot> {
    if (!ref.externalTransactionId && !ref.identifier)
      throw new PaymentError('INVALID_DATA', 'Informe o id da transação ou o identificador.');
    const raw = await this.client.request<unknown>(creds, 'GET', '/transactions', {
      query: {
        id: ref.externalTransactionId,
        clientIdentifier: ref.externalTransactionId ? undefined : ref.identifier,
      },
    });
    const parsed = transactionResponse.safeParse(raw);
    if (!parsed.success)
      throw new PaymentError(
        'PROVIDER',
        'Resposta inesperada da AmploPay ao consultar a transação.',
      );
    const t = parsed.data;
    return {
      externalTransactionId: t.id,
      identifier: t.clientIdentifier ?? null,
      status: normalizeAmploPayStatus(t.status),
      providerStatus: t.status,
      amountCents: toCents(t.amount),
      paidAt: toDate(t.payedAt),
      refundedAt: toDate(t.refundedAt),
      statusDescription: t.statusDescription ?? null,
      errorDescription: t.errorDescription ?? null,
    };
  }

  async refundTransaction(creds: Credentials, input: RefundInput): Promise<RefundResult> {
    const raw = await this.client.request<unknown>(creds, 'POST', '/producer/refunds', {
      body: {
        transactionId: input.externalTransactionId,
        reason: input.reason,
        ...(input.description && { description: input.description }),
      },
    });
    const parsed = refundResponse.safeParse(raw);
    if (!parsed.success)
      throw new PaymentError('PROVIDER', 'Resposta inesperada da AmploPay ao pedir o reembolso.');
    return {
      externalRefundId: parsed.data.id,
      status: parsed.data.status,
      amountCents: toCents(parsed.data.amount),
    };
  }

  parseWebhook(body: unknown) {
    return parseAmploPayWebhook(body);
  }
}
