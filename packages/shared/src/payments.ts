import { z } from 'zod';

export const PAYMENT_METHOD_LABEL = { PIX: 'PIX' } as const;

export const PAYMENT_STATUS_LABEL = {
  CREATING: 'Criando',
  PENDING: 'Pendente',
  COMPLETED: 'Pago',
  FAILED: 'Falhou',
  REFUNDED: 'Reembolsado',
  CHARGED_BACK: 'Chargeback',
  EXPIRED: 'Expirado',
  CANCELED: 'Cancelado',
} as const;
export type PaymentStatusKey = keyof typeof PAYMENT_STATUS_LABEL;

export const PAYMENT_ACCOUNT_STATUS_LABEL = {
  ACTIVE: 'Ativa',
  DISABLED: 'Desativada',
  INVALID: 'Credenciais inválidas',
} as const;

export const PAYMENT_REFUND_STATUS_LABEL = {
  PENDING: 'Em análise',
  COMPLETED: 'Concluído',
  CANCELED: 'Recusado',
  FAILED: 'Falhou',
} as const;

export const GATEWAY_WEBHOOK_PATH = '/api/webhooks/payments';

export const paymentAccountInputSchema = z.object({
  providerCode: z.string().trim().min(2).max(40),
  name: z.string().trim().min(2, 'Informe um nome.').max(80),
  publicKey: z.string().trim().min(8, 'Informe a chave pública.').max(300),
  secretKey: z.string().trim().min(8, 'Informe a chave secreta.').max(300),
  enabledMethods: z.array(z.enum(['PIX'])).min(1, 'Habilite ao menos um método.'),
  isDefault: z.boolean().default(false),
  accountWebhookToken: z.string().trim().min(6).max(200).optional(),
});
export type PaymentAccountInput = z.input<typeof paymentAccountInputSchema>;

export const paymentAccountUpdateSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  /** Trocar as chaves: informe as duas. */
  publicKey: z.string().trim().min(8).max(300).optional(),
  secretKey: z.string().trim().min(8).max(300).optional(),
  enabledMethods: z
    .array(z.enum(['PIX']))
    .min(1)
    .optional(),
  status: z.enum(['ACTIVE', 'DISABLED']).optional(),
  accountWebhookToken: z.string().trim().min(6).max(200).nullable().optional(),
});

export const paymentSettingInputSchema = z
  .object({
    mode: z.enum(['AUTOMATIC', 'MANUAL']),
    gatewayAccountId: z.string().uuid().nullable().optional(),
    method: z.enum(['PIX']).default('PIX'),
  })
  .refine((v) => v.mode === 'AUTOMATIC' || !!v.gatewayAccountId, {
    message: 'Escolha a conta de pagamento.',
    path: ['gatewayAccountId'],
  });

export const refundInputSchema = z.object({
  reason: z.string().trim().min(3, 'Informe o motivo.').max(300),
  description: z.string().trim().max(500).optional(),
});

export interface PaymentGatewaySummaryDTO {
  id: string | null;
  code: string;
  name: string;
  /** false = só uma opção disponível para implementação (sem adaptador). */
  available: boolean;
  enabled: boolean;
  accountsCount: number;
  activeAccounts: number;
  methods: string[];
  status: 'ACTIVE' | 'DISABLED' | 'ATTENTION' | 'EMPTY';
  isDefault: boolean;
  defaultAccountName: string | null;
  lastActivityAt: string | null;
}

export interface PaymentAccountDTO {
  id: string;
  gatewayId: string;
  gatewayCode: string;
  gatewayName: string;
  name: string;
  status: keyof typeof PAYMENT_ACCOUNT_STATUS_LABEL;
  enabledMethods: string[];
  isDefault: boolean;
  publicKeyHint: string;
  secretKeyHint: string;
  hasAccountWebhookToken: boolean;
  lastValidatedAt: string | null;
  lastValidationOk: boolean | null;
  lastError: string | null;
  lastActivityAt: string | null;
  /** Caminho (a ser colocado depois do endereço público do painel) que o provedor deve chamar. */
  webhookPath: string;
  createdAt: string;
}

export interface PaymentTransactionDTO {
  id: string;
  externalTransactionId: string | null;
  externalIdentifier: string;
  gatewayCode: string;
  gatewayName: string;
  accountId: string;
  accountName: string;
  sourceType: string;
  sourceId: string | null;
  conversationId: string | null;
  amountCents: number;
  currency: string;
  method: string;
  status: PaymentStatusKey;
  productName: string | null;
  description: string | null;
  customer: { name: string | null; email: string | null; phone: string | null };
  pix: { code: string; imageUrl: string | null; expiresAt: string | null } | null;
  feeCents: number | null;
  error: string | null;
  selection: { mode?: string; reason?: string } | null;
  paidAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  refund: {
    status: keyof typeof PAYMENT_REFUND_STATUS_LABEL;
    reason: string;
    amountCents: number | null;
    createdAt: string;
  } | null;
}

export interface PaymentSummaryDTO {
  totalCents: number;
  approvedCents: number;
  counts: Record<PaymentStatusKey, number>;
  approvalRate: number | null;
  refundedCents: number;
}
