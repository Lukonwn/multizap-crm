import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { requestDelivery, type PrismaClient } from '@multizap/database';
import { AmploPayAdapter, registerAdapter } from '@multizap/payments';
import type { GatewayClient } from '../src/lib/gateway';
import { authed, createAdmin, login, resetDb, setupTestApp, type Session } from './helpers';

const PIX =
  '00020101021126530014BR.GOV.BCB.PIX0136abc52040000530398654041.005802BR6008Brasilia63041234';
let credsStatus = 200;
let seq = 0;
const status: Record<string, string> = {};
const fakeFetch = (async (url: URL, init: RequestInit) => {
  const u = new URL(String(url));
  const path = u.pathname.replace('/api/v1/gateway', '');
  const json = (st: number, d: unknown) => new Response(JSON.stringify(d), { status: st });
  if (path === '/producer/credentials') return json(credsStatus, {});
  if (path === '/pix/receive') {
    const id = `ext-${++seq}`;
    status[id] = 'PENDING';
    return json(200, {
      transactionId: id,
      status: 'OK',
      fee: 1,
      webhookToken: `tok-${seq}`,
      pix: { code: PIX, image: null, expiresAt: '2030-01-01T00:00:00.000Z' },
    });
  }
  if (path === '/transactions')
    return json(200, {
      id: u.searchParams.get('id'),
      status: status[u.searchParams.get('id')!] ?? 'PENDING',
      amount: 10,
      payedAt: '2026-12-05T10:00:00.000Z',
    });
  if (path === '/producer/refunds')
    return json(200, { id: 'ref-1', status: 'PENDING', amount: 10 });
  void init;
  return json(404, {});
}) as unknown as typeof fetch;

let app: FastifyInstance;
let prisma: PrismaClient;
let redis: Redis;
let s: Session;
let gateway: GatewayClient;

beforeAll(async () => {
  ({ app, prisma, redis, gateway } = await setupTestApp());
  registerAdapter(new AmploPayAdapter({ fetchImpl: fakeFetch }));
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  redis.disconnect();
});
beforeEach(async () => {
  await resetDb(prisma);
  credsStatus = 200;
  await gateway.rawQueue.drain(true);
  await createAdmin(prisma);
  s = await login(app);
});

const get = (url: string) => app.inject({ method: 'GET', url, headers: authed(s, false) });
const send = (method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: authed(s), ...(payload && { payload }) });
const newAccount = (over: object = {}) =>
  send('POST', '/payments/accounts', {
    providerCode: 'amplopay',
    name: 'Principal',
    publicKey: 'pk_PUBLIC_0001',
    secretKey: 'sk_SECRET_0001',
    enabledMethods: ['PIX'],
    isDefault: true,
    ...over,
  });

describe('API de pagamentos', () => {
  it('exige login em tudo, menos no aviso do provedor', async () => {
    expect((await app.inject({ method: 'GET', url: '/payments/gateways' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/payments/transactions' })).statusCode).toBe(
      401,
    );
    const r = await app.inject({
      method: 'POST',
      url: `/webhooks/payments/${crypto.randomUUID()}`,
      payload: {},
    });
    expect(r.statusCode).toBe(404); // público: chega ao Webhook Center (conta inexistente)
  });

  it('cadastra conta sem devolver chaves; lista catálogo com opções futuras', async () => {
    const r = await newAccount();
    expect(r.statusCode).toBe(201);
    expect(r.body).not.toMatch(/SECRET|PUBLIC_0001/);
    const acc = r.json().account;
    expect(acc).toMatchObject({ secretKeyHint: '…0001', isDefault: true, status: 'ACTIVE' });
    const list = await get('/payments/gateways');
    expect(list.body).not.toMatch(/sk_SECRET/);
    const body = list.json();
    expect(body.providers.map((p: { code: string }) => p.code)).toEqual(
      expect.arrayContaining(['amplopay', 'stripe']),
    );
    expect(body.webhookBaseUrl).toMatch(/\/api\/webhooks\/payments$/);
    expect(body.accounts[0].webhookPath).toBe(`/api/webhooks/payments/${acc.id}`);
    expect((await newAccount({ name: 'Principal' })).statusCode).toBe(409);
    expect((await newAccount({ secretKey: 'x' })).statusCode).toBe(400);
    expect(
      (await send('POST', '/payments/accounts', { providerCode: 'amplopay' })).statusCode,
    ).toBe(400);
  });

  it('testa credenciais, troca padrão, desativa e audita sem segredos', async () => {
    const a = (await newAccount()).json().account;
    credsStatus = 401;
    const t = (await send('POST', `/payments/accounts/${a.id}/test`)).json();
    expect(t.ok).toBe(false);
    expect(t.account.status).toBe('INVALID');
    credsStatus = 200;
    expect((await send('POST', `/payments/accounts/${a.id}/test`)).json().account.status).toBe(
      'ACTIVE',
    );
    const b = (await newAccount({ name: 'Loja 2', isDefault: false })).json().account;
    await send('POST', `/payments/accounts/${b.id}/default`);
    expect(
      (await get('/payments/gateways'))
        .json()
        .accounts.filter((x: { isDefault: boolean }) => x.isDefault)
        .map((x: { id: string }) => x.id),
    ).toEqual([b.id]);
    expect(
      (await send('PATCH', `/payments/accounts/${b.id}`, { status: 'DISABLED' })).json().account
        .status,
    ).toBe('DISABLED');
    expect(
      (await send('PATCH', `/payments/accounts/${b.id}`, { publicKey: 'pk_PUBLIC_0009' }))
        .statusCode,
    ).toBe(400);
    const logs = await prisma.auditLog.findMany({ where: { action: { startsWith: 'payments.' } } });
    expect(logs.length).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(logs)).not.toMatch(/SECRET|PUBLIC_000/);
  });

  it('configuração manual/automática por escopo', async () => {
    const a = (await newAccount()).json().account;
    expect((await get('/payments/settings/agent/x1')).json().setting.mode).toBe('AUTOMATIC');
    expect((await send('PUT', '/payments/settings/agent/x1', { mode: 'MANUAL' })).statusCode).toBe(
      400,
    );
    expect(
      (
        await send('PUT', '/payments/settings/agent/x1', {
          mode: 'MANUAL',
          gatewayAccountId: crypto.randomUUID(),
        })
      ).statusCode,
    ).toBe(404);
    const ok = await send('PUT', '/payments/settings/agent/x1', {
      mode: 'MANUAL',
      gatewayAccountId: a.id,
    });
    expect(ok.json().setting).toMatchObject({ mode: 'MANUAL', gatewayAccountId: a.id });
    expect(
      (await send('PUT', '/payments/settings/agent/x1', { mode: 'AUTOMATIC' })).json().setting
        .gatewayAccountId,
    ).toBeNull();
  });

  it('transações: filtros, indicadores, detalhe com histórico, conferência e reembolso; webhook público confirma', async () => {
    const a = (await newAccount()).json().account;
    const engine = app.payments!;
    const tx = await engine.createCharge({
      amountCents: 1000,
      customer: { name: 'Maria', email: 'm@x.com' },
      productName: 'Curso',
      selection: { mode: 'AUTOMATIC' },
    } as never);
    await engine.createCharge({
      amountCents: 500,
      customer: { name: 'João', email: 'j@x.com' },
      selection: { mode: 'AUTOMATIC' },
    } as never);
    const list = (await get('/payments/transactions?status=PENDING')).json();
    expect(list.items).toHaveLength(2);
    expect(JSON.stringify(list)).not.toMatch(/tok-|SECRET|webhookToken/);
    expect((await get('/payments/transactions?q=maria')).json().items).toHaveLength(1);
    expect((await get('/payments/transactions?status=COMPLETED')).json().items).toHaveLength(0);
    expect((await get('/payments/transactions?limit=1')).json().nextCursor).toBeTruthy();
    expect((await get('/payments/transactions?status=XYZ')).statusCode).toBe(400);

    const det = (await get(`/payments/transactions/${tx.id}`)).json();
    expect(det.transaction).toMatchObject({
      status: 'PENDING',
      accountName: 'Principal',
      pix: { code: PIX },
    });
    expect(det.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(det.events.length).toBeGreaterThan(0);
    expect(
      (await send('POST', `/payments/transactions/${tx.id}/refund`, { reason: 'teste ok' }))
        .statusCode,
    ).toBe(409); // ainda não pago

    // o provedor avisa (token do pedido) → pago
    status[tx.externalTransactionId!] = 'COMPLETED';
    const token = (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: tx.id } }))
      .webhookTokenEnc!;
    const plain = app
      .cipher!.decrypt(Buffer.from(token), `payment:tx:${tx.id}:webhook-token`)
      .toString();
    const bad = await app.inject({
      method: 'POST',
      url: `/webhooks/payments/${a.id}`,
      payload: {
        event: 'TRANSACTION_PAID',
        token: 'errado',
        transaction: { id: tx.externalTransactionId, identifier: tx.externalIdentifier },
      },
    });
    expect(bad.statusCode).toBe(401);
    const good = await app.inject({
      method: 'POST',
      url: `/webhooks/payments/${a.id}`,
      payload: {
        event: 'TRANSACTION_PAID',
        token: plain,
        transaction: {
          id: tx.externalTransactionId,
          identifier: tx.externalIdentifier,
          status: 'COMPLETED',
        },
      },
    });
    expect(good.statusCode).toBe(200);
    expect((await get(`/payments/transactions/${tx.id}`)).json().transaction.status).toBe(
      'COMPLETED',
    );
    const sum = (await get('/payments/summary')).json();
    expect(sum).toMatchObject({ approvedCents: 1000, counts: { COMPLETED: 1, PENDING: 1 } });

    const rf = await send('POST', `/payments/transactions/${tx.id}/refund`, {
      reason: 'Cliente pediu',
    });
    expect(rf.statusCode).toBe(200);
    expect(rf.json().transaction.refund).toMatchObject({ status: 'PENDING' });
    expect(
      (await send('POST', `/payments/transactions/${tx.id}/refund`, { reason: 'de novo' }))
        .statusCode,
    ).toBe(409);
    expect((await send('POST', `/payments/transactions/${tx.id}/reconcile`)).statusCode).toBe(200);
  });
});

describe('integração com os entregáveis da IA', () => {
  async function setup() {
    const account = await prisma.account.create({
      data: { name: 'Loja', connectionType: 'WHATSAPP_WEB', status: 'CONNECTED' },
    });
    const conv = await prisma.conversation.create({
      data: {
        accountId: account.id,
        remoteJid: '5511977776666@s.whatsapp.net',
        phoneE164: '+5511977776666',
        title: 'Cliente',
        lastMessageAt: new Date(),
      },
    });
    const asset = await prisma.asset.create({
      data: {
        kind: 'FILE',
        name: 'Guia',
        storageKey: 'assets/g/original.pdf',
        mimeType: 'application/pdf',
      },
    });
    const acc = (await newAccount()).json().account;
    const item = (
      await send('POST', '/ai/deliverables', {
        name: 'Guia',
        kind: 'FILE',
        assetId: asset.id,
        approval: 'AUTO',
        requiresPayment: true,
        priceCents: 1000,
        gatewayPayment: true,
      })
    ).json();
    return { account, conv, acc, item: item.deliverable };
  }
  const link = async (conv: { id: string }, itemId: string) => {
    const r = await requestDelivery(prisma, {
      conversationId: conv.id,
      deliverableId: itemId,
      agentId: null,
    });
    const tx = await app.payments!.createCharge({
      amountCents: r.payment!.amountCents,
      customer: { name: 'Cliente', email: 'c@x.com' },
      selection: { mode: 'AUTOMATIC' },
      idempotencyKey: `ai-payment:${r.payment!.id}`,
    } as never);
    await prisma.aiPayment.update({
      where: { id: r.payment!.id },
      data: { paymentTransactionId: tx.id },
    });
    return { r, tx };
  };
  const pay = async (
    accId: string,
    tx: { id: string; externalTransactionId: string | null; externalIdentifier: string },
  ) => {
    status[tx.externalTransactionId!] = 'COMPLETED';
    const enc = (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: tx.id } }))
      .webhookTokenEnc!;
    const token = app
      .cipher!.decrypt(Buffer.from(enc), `payment:tx:${tx.id}:webhook-token`)
      .toString();
    return app.inject({
      method: 'POST',
      url: `/webhooks/payments/${accId}`,
      payload: {
        event: 'TRANSACTION_PAID',
        token,
        transaction: {
          id: tx.externalTransactionId,
          identifier: tx.externalIdentifier,
          status: 'COMPLETED',
        },
      },
    });
  };

  it('item com cobrança automática dispensa instruções manuais; sem gateway não vale como pago', async () => {
    const w = await setup();
    expect(w.item).toMatchObject({
      requiresPayment: true,
      gatewayPayment: true,
      paymentInstructions: null,
    });
    const manual = await send('POST', '/ai/deliverables', {
      name: 'Outro',
      kind: 'TEXT',
      text: 'oi',
      requiresPayment: true,
      priceCents: 1000,
    });
    expect(manual.statusCode).toBe(400); // sem gateway, instruções continuam obrigatórias
  });

  it('só libera a entrega depois que o provedor confirma; aviso repetido não duplica', async () => {
    const w = await setup();
    const { r, tx } = await link(w.conv, w.item.id);
    expect(r.delivery.status).toBe('AWAITING_PAYMENT');
    expect(
      (await prisma.aiPayment.findUniqueOrThrow({ where: { id: r.payment!.id } })).status,
    ).toBe('PENDING');
    expect((await gateway.rawQueue.getJobs(['waiting', 'delayed', 'active'])).length).toBe(0); // criar cobrança não libera nada

    expect((await pay(w.acc.id, tx)).statusCode).toBe(200);
    expect(
      (await prisma.aiPayment.findUniqueOrThrow({ where: { id: r.payment!.id } })).status,
    ).toBe('CONFIRMED');
    expect(
      (await prisma.aiDelivery.findUniqueOrThrow({ where: { id: r.delivery.id } })).status,
    ).toBe('QUEUED');
    const jobs = (await gateway.rawQueue.getJobs(['waiting', 'delayed', 'active'])).map(
      (j) => j.data,
    );
    expect(jobs).toEqual([
      { type: 'send-delivery', accountId: w.account.id, deliveryId: r.delivery.id },
    ]);

    await pay(w.acc.id, tx);
    expect((await gateway.rawQueue.getJobs(['waiting', 'delayed', 'active'])).length).toBe(1);
  });

  it('cobrança expirada cancela o pedido e nada é entregue', async () => {
    const w = await setup();
    const { r, tx } = await link(w.conv, w.item.id);
    status[tx.externalTransactionId!] = 'EXPIRED';
    await app.payments!.reconcile(tx.id);
    expect(
      (await prisma.aiDelivery.findUniqueOrThrow({ where: { id: r.delivery.id } })).status,
    ).toBe('CANCELED');
    expect(
      (await prisma.aiPayment.findUniqueOrThrow({ where: { id: r.payment!.id } })).status,
    ).toBe('CANCELED');
    expect((await gateway.rawQueue.getJobs(['waiting', 'delayed', 'active'])).length).toBe(0);
  });
});
