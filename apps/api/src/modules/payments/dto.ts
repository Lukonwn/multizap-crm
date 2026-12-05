import type {
  PaymentGateway,
  PaymentGatewayAccount,
  PaymentRefund,
  PaymentTransaction,
} from '@multizap/database';
import { GATEWAY_WEBHOOK_PATH } from '@multizap/shared';
import type { PaymentAccountDTO, PaymentTransactionDTO } from '@multizap/shared';

type Account = PaymentGatewayAccount & { gateway: PaymentGateway };

/** Nunca inclui as chaves nem o token do aviso: só as terminações (4 últimos caracteres). */
export function toAccountDTO(a: Account): PaymentAccountDTO {
  return {
    id: a.id,
    gatewayId: a.gatewayId,
    gatewayCode: a.gateway.code,
    gatewayName: a.gateway.name,
    name: a.name,
    status: a.status,
    enabledMethods: a.enabledMethods,
    isDefault: a.isDefault,
    publicKeyHint: a.publicKeyHint,
    secretKeyHint: a.secretKeyHint,
    hasAccountWebhookToken: !!a.accountWebhookTokenEnc,
    lastValidatedAt: a.lastValidatedAt?.toISOString() ?? null,
    lastValidationOk: a.lastValidationOk,
    lastError: a.lastError,
    lastActivityAt: a.lastActivityAt?.toISOString() ?? null,
    webhookPath: `${GATEWAY_WEBHOOK_PATH}/${a.id}`,
    createdAt: a.createdAt.toISOString(),
  };
}

type Tx = PaymentTransaction & {
  gateway: PaymentGateway;
  account: PaymentGatewayAccount;
  refund: PaymentRefund | null;
};

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

export function toTransactionDTO(t: Tx): PaymentTransactionDTO {
  const c = obj(t.customerData);
  const p = obj(t.paymentData);
  const s = obj(t.selection);
  return {
    id: t.id,
    externalTransactionId: t.externalTransactionId,
    externalIdentifier: t.externalIdentifier,
    gatewayCode: t.gateway.code,
    gatewayName: t.gateway.name,
    accountId: t.account.id,
    accountName: t.account.name,
    sourceType: t.sourceType,
    sourceId: t.sourceId,
    conversationId: t.conversationId,
    amountCents: t.amountCents,
    currency: t.currency,
    method: t.method,
    status: t.status,
    productName: t.productName,
    description: t.description,
    customer: { name: str(c.name), email: str(c.email), phone: str(c.phone) },
    pix: str(p.code)
      ? { code: String(p.code), imageUrl: str(p.imageUrl), expiresAt: str(p.expiresAt) }
      : null,
    feeCents: t.feeCents,
    error: t.error,
    selection: { mode: str(s.mode) ?? undefined, reason: str(s.reason) ?? undefined },
    paidAt: t.paidAt?.toISOString() ?? null,
    expiresAt: t.expiresAt?.toISOString() ?? null,
    createdAt: t.createdAt.toISOString(),
    refund: t.refund
      ? {
          status: t.refund.status,
          reason: t.refund.reason,
          amountCents: t.refund.amountCents,
          createdAt: t.refund.createdAt.toISOString(),
        }
      : null,
  };
}
