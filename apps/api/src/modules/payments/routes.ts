import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '@multizap/database';
import {
  EngineError,
  providerCatalog,
  processWebhook,
  pixQrDataUrl,
  type PaymentEngine,
} from '@multizap/payments';
import {
  PAYMENT_STATUS_LABEL,
  paymentAccountInputSchema,
  paymentAccountUpdateSchema,
  paymentSettingInputSchema,
  refundInputSchema,
  type PaymentSummaryDTO,
  type PaymentStatusKey,
} from '@multizap/shared';
import { AppError } from '../../lib/errors';
import { parse } from '../../lib/validate';
import { audit } from '../audit/service';
import { toAccountDTO, toTransactionDTO } from './dto';

const idParams = z.object({ id: z.string().uuid('Identificador inválido.') });

const STATUS_BY_ENGINE_CODE: Record<string, number> = {
  NOT_FOUND: 404,
  ACCOUNT_NOT_FOUND: 404,
  NAME_TAKEN: 409,
  REFUND_EXISTS: 409,
  NOT_REFUNDABLE: 409,
  NOT_SUPPORTED: 422,
  VALIDATION: 400,
  PROVIDER_UNKNOWN: 400,
};

/** Converte erros do motor em respostas padronizadas (mensagens já são seguras e em português). */
function wrap(e: unknown): never {
  if (e instanceof EngineError)
    throw new AppError(STATUS_BY_ENGINE_CODE[e.code] ?? 422, `PAYMENT_${e.code}`, e.message);
  throw e;
}

export async function paymentRoutes(app: FastifyInstance) {
  const { prisma } = app;
  const auth = { preHandler: app.requireAuth };
  const actor = (req: FastifyRequest) => req.auth!.user;
  const engine = (): PaymentEngine => {
    if (!app.payments)
      throw new AppError(
        503,
        'PAYMENTS_UNAVAILABLE',
        'O servidor não está configurado para guardar segredos (CREDENTIALS_MASTER_KEY).',
      );
    return app.payments;
  };
  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      return wrap(e);
    }
  };
  const accountDto = async (id: string) =>
    toAccountDTO(
      await prisma.paymentGatewayAccount.findUniqueOrThrow({
        where: { id },
        include: { gateway: true },
      }),
    );

  // ─── Gateways e contas ─────────────────────────────────────────────────

  app.get('/payments/gateways', auth, async () => {
    const e = engine();
    const [items, accounts] = await Promise.all([
      e.manager.overview(),
      prisma.paymentGatewayAccount.findMany({
        include: { gateway: true },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    return {
      gateways: items,
      accounts: accounts.map(toAccountDTO),
      providers: providerCatalog(),
      webhookBaseUrl: `${app.config.webOrigin.replace(/\/$/, '')}/api/webhooks/payments`,
    };
  });

  app.post('/payments/accounts', auth, async (req, reply) => {
    const input = parse(paymentAccountInputSchema, req.body);
    const acc = await run(() => engine().manager.createAccount(input));
    await audit(prisma, req, {
      action: 'payments.account_created',
      actorId: actor(req).id,
      entityType: 'payment_account',
      entityId: acc.id,
      details: { provider: input.providerCode, name: input.name },
    });
    return reply.code(201).send({ account: await accountDto(acc.id) });
  });

  app.patch('/payments/accounts/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const input = parse(paymentAccountUpdateSchema, req.body);
    if (!!input.publicKey !== !!input.secretKey)
      throw new AppError(400, 'VALIDATION_ERROR', 'Para trocar as chaves, informe as duas.');
    await run(() => engine().manager.updateAccount(id, input));
    await audit(prisma, req, {
      action: 'payments.account_updated',
      actorId: actor(req).id,
      entityType: 'payment_account',
      entityId: id,
      details: { fields: Object.keys(input) },
    });
    return { account: await accountDto(id) };
  });

  app.post('/payments/accounts/:id/test', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const result = await run(() => engine().manager.testAccount(id));
    await audit(prisma, req, {
      action: 'payments.account_tested',
      actorId: actor(req).id,
      entityType: 'payment_account',
      entityId: id,
      details: { ok: result.ok },
    });
    return { ...result, account: await accountDto(id) };
  });

  app.post('/payments/accounts/:id/default', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    await run(() => engine().manager.setDefault(id));
    await audit(prisma, req, {
      action: 'payments.account_default',
      actorId: actor(req).id,
      entityType: 'payment_account',
      entityId: id,
    });
    return { account: await accountDto(id) };
  });

  app.delete('/payments/accounts/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const result = await run(() => engine().manager.deleteAccount(id));
    await audit(prisma, req, {
      action: 'payments.account_removed',
      actorId: actor(req).id,
      entityType: 'payment_account',
      entityId: id,
      details: { result },
    });
    return { result };
  });

  // ─── Escolha manual/automática por escopo (agente, fluxo…) ─────────────

  const scopeParams = z.object({
    scopeType: z.string().trim().min(1).max(40),
    scopeId: z.string().trim().min(1).max(120),
  });

  app.get('/payments/settings/:scopeType', auth, async (req) => {
    const { scopeType } = parse(scopeParams.pick({ scopeType: true }), req.params);
    const rows = await prisma.paymentFlowSetting.findMany({ where: { scopeType } });
    return {
      settings: rows.map((r) => ({
        scopeId: r.scopeId,
        mode: r.mode,
        gatewayAccountId: r.gatewayAccountId,
      })),
    };
  });

  app.get('/payments/settings/:scopeType/:scopeId', auth, async (req) => {
    const { scopeType, scopeId } = parse(scopeParams, req.params);
    const s = await prisma.paymentFlowSetting.findUnique({
      where: { scopeType_scopeId: { scopeType, scopeId } },
    });
    return {
      setting: s
        ? { mode: s.mode, gatewayAccountId: s.gatewayAccountId, method: s.method }
        : { mode: 'AUTOMATIC', gatewayAccountId: null, method: 'PIX' },
    };
  });

  app.put('/payments/settings/:scopeType/:scopeId', auth, async (req) => {
    const { scopeType, scopeId } = parse(scopeParams, req.params);
    const input = parse(paymentSettingInputSchema, req.body);
    if (input.mode === 'MANUAL') {
      const acc = await prisma.paymentGatewayAccount.findUnique({
        where: { id: input.gatewayAccountId! },
      });
      if (!acc) throw new AppError(404, 'PAYMENT_ACCOUNT_NOT_FOUND', 'Conta não encontrada.');
    }
    const data = {
      mode: input.mode,
      gatewayAccountId: input.mode === 'MANUAL' ? input.gatewayAccountId! : null,
      method: input.method,
    };
    const s = await prisma.paymentFlowSetting.upsert({
      where: { scopeType_scopeId: { scopeType, scopeId } },
      create: { scopeType, scopeId, ...data },
      update: data,
    });
    await audit(prisma, req, {
      action: 'payments.setting_saved',
      actorId: actor(req).id,
      entityType: 'payment_setting',
      entityId: s.id,
      details: { scopeType, scopeId, mode: input.mode },
    });
    return { setting: { mode: s.mode, gatewayAccountId: s.gatewayAccountId, method: s.method } };
  });

  // ─── Transações ────────────────────────────────────────────────────────

  const listQuery = z.object({
    status: z
      .enum(Object.keys(PAYMENT_STATUS_LABEL) as [PaymentStatusKey, ...PaymentStatusKey[]])
      .optional(),
    gatewayId: z.string().uuid().optional(),
    accountId: z.string().uuid().optional(),
    method: z.enum(['PIX']).optional(),
    q: z.string().trim().max(100).optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().uuid().optional(),
  });

  async function where(q: z.infer<typeof listQuery>): Promise<Prisma.PaymentTransactionWhereInput> {
    const w: Prisma.PaymentTransactionWhereInput = {};
    if (q.status) w.status = q.status;
    if (q.gatewayId) w.gatewayId = q.gatewayId;
    if (q.accountId) w.gatewayAccountId = q.accountId;
    if (q.method) w.method = q.method;
    if (q.from || q.to)
      w.createdAt = { ...(q.from && { gte: q.from }), ...(q.to && { lte: q.to }) };
    if (q.q) {
      // Busca sem diferenciar maiúsculas no nome/e-mail/telefone do cliente (campos em JSON).
      const like = `%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const customerIds = (
        await prisma.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM payment_transactions
          WHERE customer_data->>'name' ILIKE ${like} OR customer_data->>'email' ILIKE ${like}
             OR customer_data->>'phone' ILIKE ${like} LIMIT 200`
      ).map((r) => r.id);
      w.OR = [
        { externalTransactionId: { contains: q.q, mode: 'insensitive' } },
        { externalIdentifier: { contains: q.q, mode: 'insensitive' } },
        { productName: { contains: q.q, mode: 'insensitive' } },
        { id: { in: customerIds } },
      ];
    }
    return w;
  }

  app.get('/payments/transactions', auth, async (req) => {
    const q = parse(listQuery, req.query);
    const rows = await prisma.paymentTransaction.findMany({
      where: await where(q),
      include: { gateway: true, account: true, refund: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor && { cursor: { id: q.cursor }, skip: 1 }),
    });
    const more = rows.length > q.limit;
    const page = more ? rows.slice(0, q.limit) : rows;
    return {
      items: page.map(toTransactionDTO),
      nextCursor: more ? page[page.length - 1]!.id : null,
    };
  });

  app.get('/payments/summary', auth, async (req): Promise<PaymentSummaryDTO> => {
    const q = parse(
      listQuery.pick({ from: true, to: true, gatewayId: true, accountId: true }),
      req.query,
    );
    const base: Prisma.PaymentTransactionWhereInput = {
      ...(q.gatewayId && { gatewayId: q.gatewayId }),
      ...(q.accountId && { gatewayAccountId: q.accountId }),
      ...((q.from || q.to) && {
        createdAt: { ...(q.from && { gte: q.from }), ...(q.to && { lte: q.to }) },
      }),
    };
    const groups = await prisma.paymentTransaction.groupBy({
      by: ['status'],
      where: base,
      _count: { _all: true },
      _sum: { amountCents: true },
    });
    const counts = Object.fromEntries(
      Object.keys(PAYMENT_STATUS_LABEL).map((k) => [k, 0]),
    ) as Record<PaymentStatusKey, number>;
    let totalCents = 0;
    let approvedCents = 0;
    let refundedCents = 0;
    for (const g of groups) {
      counts[g.status] = g._count._all;
      const sum = g._sum.amountCents ?? 0;
      totalCents += sum;
      if (g.status === 'COMPLETED') approvedCents = sum;
      if (g.status === 'REFUNDED') refundedCents = sum;
    }
    const decided = counts.COMPLETED + counts.FAILED + counts.EXPIRED + counts.CANCELED;
    return {
      totalCents,
      approvedCents,
      counts,
      approvalRate: decided ? counts.COMPLETED / decided : null,
      refundedCents,
    };
  });

  app.get('/payments/transactions/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const tx = await run(() => engine().getTransaction(id));
    const [events, hooks] = await Promise.all([
      prisma.paymentTransactionEvent.findMany({
        where: { transactionId: id },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.paymentWebhookEvent.findMany({
        where: { transactionId: id },
        orderBy: { receivedAt: 'asc' },
        select: {
          id: true,
          eventType: true,
          validation: true,
          processing: true,
          error: true,
          receivedAt: true,
        },
      }),
    ]);
    const dto = toTransactionDTO(tx);
    return {
      transaction: dto,
      qrDataUrl: dto.pix && tx.status === 'PENDING' ? await pixQrDataUrl(dto.pix.code) : null,
      events: events.map((e) => ({
        id: e.id,
        type: e.type,
        details: e.details,
        createdAt: e.createdAt.toISOString(),
      })),
      webhooks: hooks.map((h) => ({ ...h, receivedAt: h.receivedAt.toISOString() })),
    };
  });

  app.post('/payments/transactions/:id/reconcile', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const tx = await run(() => engine().reconcile(id));
    return { transaction: toTransactionDTO(tx) };
  });

  app.post('/payments/transactions/:id/refund', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const input = parse(refundInputSchema, req.body);
    await run(() => engine().refund(id, { ...input, requestedBy: actor(req).id }));
    await audit(prisma, req, {
      action: 'payments.refund_requested',
      actorId: actor(req).id,
      entityType: 'payment_transaction',
      entityId: id,
    });
    return { transaction: toTransactionDTO(await run(() => engine().getTransaction(id))) };
  });

  // ─── Aviso dos provedores (público: autenticado pelo token do pedido) ───

  await app.register(async (scope) => {
    scope.post(
      '/webhooks/payments/:accountId',
      { config: { rateLimit: { max: 120, timeWindow: '1 minute' } }, bodyLimit: 64 * 1024 },
      async (req, reply) => {
        const { accountId } = parse(z.object({ accountId: z.string().uuid() }), req.params);
        if (!app.payments)
          return reply
            .code(503)
            .send({ ok: false, message: 'Pagamentos não configurados no servidor.' });
        const out = await processWebhook(app.payments, accountId, req.body);
        return reply.code(out.httpStatus).send(out.body);
      },
    );
  });
}
