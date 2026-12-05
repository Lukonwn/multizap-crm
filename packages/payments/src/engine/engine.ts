import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type {
  PaymentGatewayAccount,
  PaymentGateway,
  PaymentRefund,
  PaymentTransaction,
  PaymentWait,
  Prisma,
  PrismaClient,
} from '@multizap/database';
import type { CredentialCipher } from '@multizap/shared/crypto';
import { GatewayManager } from '../gateway-manager';
import { getAdapter } from '../registry';
import { canTransition, waitOutcome } from '../status';
import {
  PAYMENT_METHODS,
  PaymentError,
  type PaymentAdapter,
  type PaymentMethod,
  type PaymentStatusValue,
} from '../types';
import { EngineError } from './errors';

type Log = (msg: string, extra?: Record<string, unknown>) => void;

export interface EngineDeps {
  prisma: PrismaClient;
  cipher: CredentialCipher;
  /** Endereço público onde os avisos dos provedores chegam: `${base}/${accountId}`. */
  webhookBaseUrl: string;
  log?: Log;
  now?: () => Date;
}

export const txWebhookAad = (id: string) => `payment:tx:${id}:webhook-token`;

export const chargeRequestSchema = z.object({
  sourceType: z.string().min(1).max(40).default('manual'),
  sourceId: z.string().max(120).nullish(),
  flowId: z.string().max(120).nullish(),
  flowExecutionId: z.string().max(120).nullish(),
  conversationId: z.string().uuid().nullish(),
  /** Mesma chave = mesma cobrança. */
  idempotencyKey: z.string().min(3).max(200).nullish(),
  selection: z
    .object({
      mode: z.enum(['AUTOMATIC', 'MANUAL']),
      accountId: z.string().uuid().nullish(),
    })
    .default({ mode: 'AUTOMATIC' }),
  method: z.enum(PAYMENT_METHODS).default('PIX'),
  amountCents: z.number().int().min(1, 'Valor mínimo: R$ 0,01.').max(100_000_000),
  customer: z.object({
    name: z.string().trim().min(1, 'Informe o nome do cliente.').max(120),
    email: z.string().trim().email('E-mail do cliente inválido.').max(160),
    phone: z.string().trim().max(40).nullish(),
  }),
  productName: z.string().trim().max(160).nullish(),
  description: z.string().trim().max(500).nullish(),
});
export type ChargeRequest = z.input<typeof chargeRequestSchema>;

export type TransactionWithRefs = PaymentTransaction & {
  gateway: PaymentGateway;
  account: PaymentGatewayAccount;
  refund: PaymentRefund | null;
};

export interface StatusChange {
  transaction: PaymentTransaction;
  from: PaymentStatusValue;
  to: PaymentStatusValue;
  source: 'webhook' | 'poll' | 'manual' | 'engine';
}

export interface WaitResumed {
  wait: PaymentWait;
  transaction: PaymentTransaction;
  outcome: string;
}

const isUnique = (e: unknown) => (e as { code?: string })?.code === 'P2002';
const newIdentifier = () => `mz-${randomUUID().replaceAll('-', '').slice(0, 20)}`;

/**
 * Payment Engine: recebe pedidos de cobrança (dos fluxos, da IA, do painel), escolhe gateway e conta,
 * cria a transação, mantém o status normalizado, controla idempotência e avisa quem depende do
 * pagamento (listeners e esperas duráveis). Não conhece nenhum provedor específico: tudo passa pelo
 * PaymentAdapter registrado.
 */
export class PaymentEngine {
  readonly manager: GatewayManager;
  private readonly statusListeners: ((e: StatusChange) => Promise<void>)[] = [];
  private readonly waitListeners: ((e: WaitResumed) => Promise<void>)[] = [];
  private readonly log: Log;

  constructor(private readonly d: EngineDeps) {
    this.manager = new GatewayManager(d.prisma, d.cipher);
    this.log = d.log ?? (() => undefined);
  }

  private get prisma() {
    return this.d.prisma;
  }
  get db(): PrismaClient {
    return this.d.prisma;
  }
  get cipher(): CredentialCipher {
    return this.d.cipher;
  }
  get logger(): Log {
    return this.log;
  }
  private now() {
    return (this.d.now ?? (() => new Date()))();
  }

  onStatusChange(fn: (e: StatusChange) => Promise<void>) {
    this.statusListeners.push(fn);
  }
  onWaitResumed(fn: (e: WaitResumed) => Promise<void>) {
    this.waitListeners.push(fn);
  }

  webhookUrl(accountId: string) {
    return `${this.d.webhookBaseUrl.replace(/\/$/, '')}/${accountId}`;
  }

  // ─── Escolha da conta ────────────────────────────────────────────────────

  /**
   * MANUAL: usa exatamente a conta escolhida; se estiver desativada/inválida, falha (nunca troca de conta).
   * AUTOMÁTICO: conta padrão global, validada (ativa, gateway ligado, método habilitado); sem padrão, erro.
   * Nunca escolhe conta aleatória nem desativada. Regras de roteamento futuras entram aqui.
   */
  async resolveAccount(
    sel: { mode: 'AUTOMATIC' | 'MANUAL'; accountId?: string | null },
    method: PaymentMethod,
  ) {
    let account: (PaymentGatewayAccount & { gateway: PaymentGateway }) | null;
    let reason: string;
    if (sel.mode === 'MANUAL') {
      if (!sel.accountId)
        throw new EngineError('ACCOUNT_NOT_FOUND', 'Escolha a conta de pagamento deste fluxo.');
      account = await this.prisma.paymentGatewayAccount.findUnique({
        where: { id: sel.accountId },
        include: { gateway: true },
      });
      if (!account)
        throw new EngineError(
          'ACCOUNT_NOT_FOUND',
          'A conta de pagamento escolhida não existe mais.',
        );
      reason = 'manual';
    } else {
      account = await this.prisma.paymentGatewayAccount.findFirst({
        where: { isDefault: true },
        include: { gateway: true },
      });
      if (!account)
        throw new EngineError(
          'NO_DEFAULT_ACCOUNT',
          'Nenhuma conta padrão definida. Defina uma em Configurações → Pagamentos → Gateways.',
        );
      reason = 'conta padrão';
    }
    if (account.status === 'DISABLED')
      throw new EngineError('ACCOUNT_DISABLED', `A conta "${account.name}" está desativada.`);
    if (account.status === 'INVALID')
      throw new EngineError(
        'ACCOUNT_INVALID',
        `As credenciais da conta "${account.name}" foram recusadas. Atualize as chaves.`,
      );
    if (!account.gateway.enabled)
      throw new EngineError(
        'GATEWAY_DISABLED',
        `O gateway "${account.gateway.name}" está desativado.`,
      );
    if (!account.enabledMethods.includes(method))
      throw new EngineError(
        'METHOD_NOT_ENABLED',
        `A conta "${account.name}" não está habilitada para ${method}.`,
      );
    const adapter = getAdapter(account.gateway.code);
    if (!adapter?.getCapabilities().methods.includes(method))
      throw new EngineError('PROVIDER_UNKNOWN', `O provedor não suporta ${method}.`);
    return { account, adapter, reason };
  }

  // ─── Cobrança ────────────────────────────────────────────────────────────

  private async event(transactionId: string, type: string, details: Prisma.InputJsonValue = {}) {
    await this.prisma.paymentTransactionEvent
      .create({ data: { transactionId, type, details } })
      .catch(() => undefined);
  }

  async getTransaction(id: string): Promise<TransactionWithRefs> {
    const tx = await this.prisma.paymentTransaction.findUnique({
      where: { id },
      include: { gateway: true, account: true, refund: true },
    });
    if (!tx) throw new EngineError('NOT_FOUND', 'Transação não encontrada.');
    return tx;
  }

  /** Cria a cobrança no provedor. Cobrança criada NÃO é cobrança paga: o status inicial é PENDING. */
  async createCharge(raw: ChargeRequest): Promise<TransactionWithRefs> {
    const parsed = chargeRequestSchema.safeParse(raw);
    if (!parsed.success)
      throw new EngineError(
        'VALIDATION',
        parsed.error.issues[0]?.message ?? 'Dados da cobrança inválidos.',
      );
    const req = parsed.data;

    if (req.idempotencyKey) {
      const existing = await this.prisma.paymentTransaction.findUnique({
        where: { idempotencyKey: req.idempotencyKey },
      });
      if (existing) return this.getTransaction(existing.id);
    }

    const { account, adapter, reason } = await this.resolveAccount(req.selection, req.method);
    const credentials = this.manager.loadCredentials(account);
    const identifier = newIdentifier();
    const selection = { mode: req.selection.mode, reason, accountId: account.id };

    // 1) Grava a intenção ANTES de chamar o provedor (o aviso pode chegar antes da resposta).
    let row: PaymentTransaction;
    try {
      row = await this.prisma.paymentTransaction.create({
        data: {
          gatewayId: account.gatewayId,
          gatewayAccountId: account.id,
          sourceType: req.sourceType,
          sourceId: req.sourceId ?? null,
          flowId: req.flowId ?? null,
          flowExecutionId: req.flowExecutionId ?? null,
          conversationId: req.conversationId ?? null,
          externalIdentifier: identifier,
          idempotencyKey: req.idempotencyKey ?? null,
          amountCents: req.amountCents,
          method: req.method,
          status: 'CREATING',
          productName: req.productName ?? null,
          description: req.description ?? null,
          customerData: {
            name: req.customer.name,
            email: req.customer.email,
            phone: req.customer.phone ?? null,
          },
          selection,
        },
      });
    } catch (err) {
      if (isUnique(err) && req.idempotencyKey) {
        const existing = await this.prisma.paymentTransaction.findUniqueOrThrow({
          where: { idempotencyKey: req.idempotencyKey },
        });
        return this.getTransaction(existing.id);
      }
      throw err;
    }
    await this.event(row.id, 'CREATING', { accountId: account.id, mode: selection.mode });

    // 2) Chama o provedor.
    try {
      const result = await adapter.createCharge(credentials, {
        identifier,
        amountCents: req.amountCents,
        method: req.method,
        customer: req.customer,
        product: req.productName ? { id: row.id, name: req.productName } : null,
        description: req.description ?? null,
        callbackUrl: this.webhookUrl(account.id),
      });
      await this.prisma.paymentTransaction.update({
        where: { id: row.id },
        data: {
          externalTransactionId: result.externalTransactionId,
          status: result.status,
          feeCents: result.feeCents,
          paymentData: result.pix
            ? {
                code: result.pix.code,
                imageUrl: result.pix.imageUrl,
                expiresAt: result.pix.expiresAt?.toISOString() ?? null,
              }
            : {},
          expiresAt: result.pix?.expiresAt ?? null,
          error: result.errorDescription,
          ...(result.webhookToken && {
            webhookTokenEnc: new Uint8Array(
              this.d.cipher.encrypt(result.webhookToken, txWebhookAad(row.id)),
            ),
          }),
        },
      });
      await this.prisma.paymentGatewayAccount.update({
        where: { id: account.id },
        data: { lastActivityAt: this.now() },
      });
      await this.event(row.id, result.status === 'FAILED' ? 'CHARGE_REFUSED' : 'CHARGE_CREATED', {
        providerStatus: result.providerStatus,
      });
      if (result.status === 'FAILED')
        throw new EngineError(
          'CHARGE_FAILED',
          result.errorDescription ?? 'O provedor recusou a cobrança.',
        );
    } catch (err) {
      if (err instanceof EngineError) throw err;
      const message =
        err instanceof PaymentError ? err.message : 'Falha inesperada ao criar a cobrança.';
      await this.prisma.paymentTransaction.update({
        where: { id: row.id },
        data: { status: 'FAILED', error: message.slice(0, 300) },
      });
      await this.event(row.id, 'CHARGE_ERROR', {
        code: err instanceof PaymentError ? err.code : 'UNKNOWN',
        message: message.slice(0, 200),
      });
      this.log('Cobrança não criada', {
        transactionId: row.id,
        code: err instanceof PaymentError ? err.code : 'UNKNOWN',
      });
      throw new EngineError('CHARGE_FAILED', message);
    }
    return this.getTransaction(row.id);
  }

  // ─── Status ──────────────────────────────────────────────────────────────

  /**
   * Aplica um novo status (vindo de aviso validado, consulta ao provedor ou ação do administrador).
   * Compare-and-set: dois avisos simultâneos não aplicam a mesma mudança duas vezes. Depois da mudança
   * retoma as esperas e avisa os ouvintes (Flow Engine, entregáveis da IA…).
   */
  async applyStatus(
    transactionId: string,
    to: PaymentStatusValue,
    opts: { source: StatusChange['source']; paidAt?: Date | null; note?: string } = {
      source: 'engine',
    },
  ): Promise<{ changed: boolean; transaction: PaymentTransaction }> {
    const tx = await this.prisma.paymentTransaction.findUniqueOrThrow({
      where: { id: transactionId },
    });
    const from = tx.status as PaymentStatusValue;
    if (!canTransition(from, to)) return { changed: false, transaction: tx };
    const claimed = await this.prisma.paymentTransaction.updateMany({
      where: { id: tx.id, status: from },
      data: {
        status: to,
        ...(to === 'COMPLETED' && { paidAt: opts.paidAt ?? this.now(), error: null }),
      },
    });
    if (claimed.count !== 1)
      return { changed: false, transaction: await this.getTransaction(tx.id) };
    const fresh = await this.prisma.paymentTransaction.findUniqueOrThrow({ where: { id: tx.id } });
    await this.event(tx.id, 'STATUS_CHANGED', {
      from,
      to,
      source: opts.source,
      ...(opts.note && { note: opts.note }),
    });
    await this.resumeWaits(fresh, to);
    for (const l of this.statusListeners)
      await l({ transaction: fresh, from, to, source: opts.source }).catch(async (err: unknown) => {
        this.log('Ouvinte de pagamento falhou', {
          transactionId: tx.id,
          err: String(err).slice(0, 200),
        });
        await this.event(tx.id, 'LISTENER_FAILED', { to, error: String(err).slice(0, 200) });
      });
    return { changed: true, transaction: fresh };
  }

  /** Recuperação: pergunta o status ao provedor (quando um aviso se perdeu) e aplica. */
  async reconcile(transactionId: string): Promise<TransactionWithRefs> {
    const tx = await this.getTransaction(transactionId);
    const adapter = getAdapter(tx.gateway.code);
    if (!adapter) throw new EngineError('PROVIDER_UNKNOWN', 'Provedor sem integração disponível.');
    const creds = this.manager.loadCredentials(tx.account);
    let snap;
    try {
      snap = await adapter.getTransaction(creds, {
        externalTransactionId: tx.externalTransactionId ?? undefined,
        identifier: tx.externalTransactionId ? undefined : tx.externalIdentifier,
      });
    } catch (err) {
      if (err instanceof PaymentError && err.code === 'NOT_FOUND') {
        await this.event(tx.id, 'RECONCILE_NOT_FOUND');
        return tx;
      }
      throw new EngineError(
        'CHARGE_FAILED',
        err instanceof PaymentError ? err.message : 'Falha ao consultar o provedor.',
      );
    }
    await this.prisma.paymentTransaction.update({
      where: { id: tx.id },
      data: {
        lastCheckedAt: this.now(),
        ...(!tx.externalTransactionId && { externalTransactionId: snap.externalTransactionId }),
      },
    });
    await this.event(tx.id, 'RECONCILED', { providerStatus: snap.providerStatus });
    await this.applyStatus(tx.id, snap.status, { source: 'poll', paidAt: snap.paidAt });
    return this.getTransaction(tx.id);
  }

  /** Transações pendentes há algum tempo: consulta o provedor para recuperar avisos perdidos. */
  async reconcilePending(olderThanMs = 10 * 60_000, limit = 20): Promise<number> {
    const rows = await this.prisma.paymentTransaction.findMany({
      where: {
        status: { in: ['PENDING', 'CREATING'] },
        createdAt: { lt: new Date(this.now().getTime() - olderThanMs) },
        OR: [
          { lastCheckedAt: null },
          { lastCheckedAt: { lt: new Date(this.now().getTime() - olderThanMs) } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    let n = 0;
    for (const r of rows) {
      await this.reconcile(r.id)
        .then(() => n++)
        .catch((err: unknown) =>
          this.log('Reconciliação falhou', { transactionId: r.id, err: String(err).slice(0, 160) }),
        );
    }
    return n;
  }

  // ─── Reembolso ───────────────────────────────────────────────────────────

  /** Solicita o reembolso de uma transação paga. Um por transação; não duplica. */
  async refund(
    transactionId: string,
    input: { reason: string; description?: string | null; requestedBy?: string | null },
  ) {
    const tx = await this.getTransaction(transactionId);
    const adapter = getAdapter(tx.gateway.code);
    if (!adapter?.getCapabilities().operations.includes('refundTransaction'))
      throw new EngineError(
        'NOT_SUPPORTED',
        'Este provedor não oferece reembolso pela integração.',
      );
    if (tx.status !== 'COMPLETED')
      throw new EngineError('NOT_REFUNDABLE', 'Só uma transação paga pode ser reembolsada.');
    if (!tx.externalTransactionId)
      throw new EngineError('NOT_REFUNDABLE', 'A transação não tem identificador no provedor.');

    let refund: PaymentRefund;
    try {
      refund = await this.prisma.paymentRefund.create({
        data: {
          transactionId: tx.id,
          reason: input.reason,
          description: input.description ?? null,
          requestedBy: input.requestedBy ?? null,
        },
      });
    } catch (err) {
      if (!isUnique(err)) throw err;
      const existing = await this.prisma.paymentRefund.findUniqueOrThrow({
        where: { transactionId: tx.id },
      });
      if (existing.status !== 'FAILED')
        throw new EngineError(
          'REFUND_EXISTS',
          'Já existe uma solicitação de reembolso para esta transação.',
        );
      // Tentativa anterior falhou antes de chegar ao provedor: pode repetir sobre a mesma linha.
      refund = await this.prisma.paymentRefund.update({
        where: { id: existing.id },
        data: {
          status: 'PENDING',
          error: null,
          reason: input.reason,
          description: input.description ?? null,
        },
      });
    }
    try {
      const r = await adapter.refundTransaction(this.manager.loadCredentials(tx.account), {
        externalTransactionId: tx.externalTransactionId,
        reason: input.reason,
        description: input.description,
      });
      refund = await this.prisma.paymentRefund.update({
        where: { id: refund.id },
        data: {
          externalRefundId: r.externalRefundId,
          status: r.status,
          amountCents: r.amountCents,
          ...(r.status === 'COMPLETED' && { completedAt: this.now() }),
        },
      });
      await this.event(tx.id, 'REFUND_REQUESTED', { status: r.status });
      if (r.status === 'COMPLETED') await this.applyStatus(tx.id, 'REFUNDED', { source: 'engine' });
      return refund;
    } catch (err) {
      const duplicate = err instanceof PaymentError && err.code === 'DUPLICATE';
      const message =
        err instanceof PaymentError ? err.message : 'Falha inesperada ao pedir o reembolso.';
      await this.prisma.paymentRefund.update({
        where: { id: refund.id },
        // Se o provedor diz que já existe, o pedido não falhou: segue em análise lá.
        data: duplicate
          ? { status: 'PENDING', error: 'O provedor já tinha uma solicitação para esta transação.' }
          : { status: 'FAILED', error: message.slice(0, 300) },
      });
      await this.event(tx.id, 'REFUND_ERROR', { message: message.slice(0, 200), duplicate });
      throw new EngineError(duplicate ? 'REFUND_EXISTS' : 'REFUND_FAILED', message);
    }
  }

  /** Aviso de reembolso do provedor: atualiza o pedido e, quando concluído, a transação. */
  async applyRefundEvent(
    tx: PaymentTransaction,
    ev: {
      externalRefundId: string;
      status: 'PENDING' | 'COMPLETED' | 'CANCELED';
      amountCents: number | null;
      rejectedReason: string | null;
    },
  ) {
    const existing = await this.prisma.paymentRefund.findUnique({
      where: { transactionId: tx.id },
    });
    const data = {
      externalRefundId: ev.externalRefundId,
      status: ev.status,
      ...(ev.amountCents !== null && { amountCents: ev.amountCents }),
      ...(ev.status === 'CANCELED' && {
        error: ev.rejectedReason ?? 'Reembolso recusado pelo provedor.',
      }),
      ...(ev.status === 'COMPLETED' && { completedAt: this.now() }),
    };
    if (existing) {
      // Não regride um reembolso já concluído.
      if (existing.status === 'COMPLETED') return;
      await this.prisma.paymentRefund.update({ where: { id: existing.id }, data });
    } else {
      await this.prisma.paymentRefund.create({
        data: {
          transactionId: tx.id,
          reason: 'Solicitado no provedor',
          requestedBy: 'provider',
          ...data,
        },
      });
    }
    await this.event(tx.id, 'REFUND_UPDATED', { status: ev.status });
    if (ev.status === 'COMPLETED') await this.applyStatus(tx.id, 'REFUNDED', { source: 'webhook' });
  }

  // ─── Esperas duráveis ("Aguardar pagamento") ─────────────────────────────

  /**
   * Registra a espera por um pagamento. Não bloqueia nada: se a transação já terminou, devolve o
   * desfecho na hora; senão fica WAITING e é retomada pelo aviso (ou expira no prazo). A mesma
   * `resumeKey` nunca cria duas esperas.
   */
  async createWait(input: {
    transactionId: string;
    resumeKey: string;
    timeoutSeconds?: number | null;
    context?: Prisma.InputJsonValue;
  }): Promise<{ wait: PaymentWait; resolved: boolean }> {
    const tx = await this.prisma.paymentTransaction.findUniqueOrThrow({
      where: { id: input.transactionId },
    });
    const outcome = waitOutcome(tx.status as PaymentStatusValue);
    try {
      const wait = await this.prisma.paymentWait.create({
        data: {
          transactionId: tx.id,
          resumeKey: input.resumeKey,
          timeoutAt: input.timeoutSeconds
            ? new Date(this.now().getTime() + input.timeoutSeconds * 1000)
            : null,
          context: input.context ?? {},
          ...(outcome && { status: 'RESUMED', outcome, resumedAt: this.now() }),
        },
      });
      return { wait, resolved: !!outcome };
    } catch (err) {
      if (!isUnique(err)) throw err;
      const wait = await this.prisma.paymentWait.findUniqueOrThrow({
        where: { resumeKey: input.resumeKey },
      });
      return { wait, resolved: wait.status !== 'WAITING' };
    }
  }

  private async resumeWaits(tx: PaymentTransaction, to: PaymentStatusValue) {
    const outcome = waitOutcome(to);
    if (!outcome) return;
    const waits = await this.prisma.paymentWait.findMany({
      where: { transactionId: tx.id, status: 'WAITING' },
    });
    for (const w of waits) {
      const claimed = await this.prisma.paymentWait.updateMany({
        where: { id: w.id, status: 'WAITING' },
        data: { status: 'RESUMED', outcome, resumedAt: this.now() },
      });
      if (claimed.count !== 1) continue;
      const wait = await this.prisma.paymentWait.findUniqueOrThrow({ where: { id: w.id } });
      await this.event(tx.id, 'WAIT_RESUMED', { resumeKey: w.resumeKey, outcome });
      for (const l of this.waitListeners)
        await l({ wait, transaction: tx, outcome }).catch((err: unknown) =>
          this.log('Retomada falhou', { resumeKey: w.resumeKey, err: String(err).slice(0, 160) }),
        );
    }
  }

  /** Esgota as esperas vencidas (saída "tempo esgotado"). Chamado periodicamente pelo worker. */
  async expireWaits(): Promise<number> {
    const due = await this.prisma.paymentWait.findMany({
      where: { status: 'WAITING', timeoutAt: { lte: this.now() } },
    });
    let n = 0;
    for (const w of due) {
      const claimed = await this.prisma.paymentWait.updateMany({
        where: { id: w.id, status: 'WAITING' },
        data: { status: 'TIMED_OUT', outcome: 'TIMEOUT', resumedAt: this.now() },
      });
      if (claimed.count !== 1) continue;
      n++;
      const wait = await this.prisma.paymentWait.findUniqueOrThrow({ where: { id: w.id } });
      const transaction = await this.prisma.paymentTransaction.findUniqueOrThrow({
        where: { id: w.transactionId },
      });
      for (const l of this.waitListeners)
        await l({ wait, transaction, outcome: 'TIMEOUT' }).catch(() => undefined);
    }
    return n;
  }

  /** Adaptador do provedor de uma transação (para quem precisa chamar operações específicas). */
  adapterOf(tx: { gateway: { code: string } }): PaymentAdapter | undefined {
    return getAdapter(tx.gateway.code);
  }
}
