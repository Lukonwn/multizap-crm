/** Tipos do motor de pagamentos. Nada aqui é específico de um provedor. */

export const PAYMENT_METHODS = ['PIX'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** Status INTERNOS: iguais para todos os provedores (nunca misturar com os do provedor). */
export const PAYMENT_STATUSES = [
  'CREATING',
  'PENDING',
  'COMPLETED',
  'FAILED',
  'REFUNDED',
  'CHARGED_BACK',
  'EXPIRED',
  'CANCELED',
] as const;
export type PaymentStatusValue = (typeof PAYMENT_STATUSES)[number];

export type PaymentOperation =
  'createCharge' | 'getTransaction' | 'refundTransaction' | 'validateCredentials';

export interface Credentials {
  publicKey: string;
  secretKey: string;
}

export interface Capabilities {
  methods: PaymentMethod[];
  operations: PaymentOperation[];
}

export interface CustomerData {
  name: string;
  email: string;
  phone?: string | null;
}

export interface CreateChargeInput {
  /** Identificador único criado por nós (o provedor devolve o mesmo valor ao consultar). */
  identifier: string;
  amountCents: number;
  method: PaymentMethod;
  customer: CustomerData;
  product?: { id: string; name: string } | null;
  description?: string | null;
  /** Endereço que o provedor chamará quando o status mudar (webhook desta conta). */
  callbackUrl: string;
}

export interface CreateChargeResult {
  externalTransactionId: string;
  /** Status interno logo após a criação (nunca COMPLETED: pagar exige evento/consulta). */
  status: PaymentStatusValue;
  providerStatus: string;
  feeCents: number | null;
  /** Token exclusivo do pedido para validar o webhook (exibido pelo provedor só aqui). */
  webhookToken: string | null;
  pix: { code: string; imageUrl: string | null; expiresAt: Date | null } | null;
  details: string | null;
  errorDescription: string | null;
}

export interface TransactionSnapshot {
  externalTransactionId: string;
  identifier: string | null;
  status: PaymentStatusValue;
  providerStatus: string;
  amountCents: number | null;
  paidAt: Date | null;
  refundedAt: Date | null;
  statusDescription: string | null;
  errorDescription: string | null;
}

export interface RefundInput {
  externalTransactionId: string;
  reason: string;
  description?: string | null;
}

export interface RefundResult {
  externalRefundId: string;
  status: 'PENDING' | 'COMPLETED' | 'CANCELED';
  amountCents: number | null;
}

/** Aviso do provedor, já validado em formato e traduzido para termos internos. */
export interface ParsedWebhook {
  /** Nome do evento no provedor. */
  event: string;
  /** Token enviado no corpo (nunca registrar). */
  token: string;
  /** Entidade principal: transação ou reembolso. */
  kind: 'transaction' | 'refund' | 'other';
  externalTransactionId: string | null;
  externalIdentifier: string | null;
  /** Para kind = transaction: status interno resultante do evento (null = sem mudança). */
  newStatus: PaymentStatusValue | null;
  paidAt: Date | null;
  /** Para kind = refund. */
  refund: {
    externalRefundId: string;
    status: 'PENDING' | 'COMPLETED' | 'CANCELED';
    amountCents: number | null;
    rejectedReason: string | null;
  } | null;
  /** Chave de idempotência: o mesmo aviso repetido tem sempre a mesma chave. */
  dedupeKey: string;
  /** Corpo sem tokens, documentos, endereço e dados de pagador (seguro para guardar). */
  redacted: Record<string, unknown>;
}

export type PaymentErrorCode =
  | 'AUTH'
  | 'INVALID_DATA'
  | 'DUPLICATE'
  | 'RATE_LIMIT'
  | 'BLOCKED'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'PROVIDER'
  | 'NOT_SUPPORTED'
  | 'NOT_FOUND';

/** Erro seguro para exibir: a mensagem nunca contém chaves nem tokens. */
export class PaymentError extends Error {
  constructor(
    readonly code: PaymentErrorCode,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'PaymentError';
  }
}

/**
 * Contrato de cada provedor. Implementar só o que a documentação do provedor realmente oferece:
 * o que faltar deve estar fora de `getCapabilities().operations`.
 */
export interface PaymentAdapter {
  readonly code: string;
  readonly name: string;
  getCapabilities(): Capabilities;
  validateCredentials(creds: Credentials): Promise<{ ok: boolean; message: string }>;
  createCharge(creds: Credentials, input: CreateChargeInput): Promise<CreateChargeResult>;
  getTransaction(
    creds: Credentials,
    ref: { externalTransactionId?: string; identifier?: string },
  ): Promise<TransactionSnapshot>;
  refundTransaction(creds: Credentials, input: RefundInput): Promise<RefundResult>;
  /** Valida o formato do aviso e o traduz. Lança PaymentError('INVALID_DATA') se não for válido. */
  parseWebhook(body: unknown): ParsedWebhook;
}
