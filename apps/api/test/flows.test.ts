import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { PrismaClient } from '@multizap/database';
import { authed, createAdmin, login, resetDb, setupTestApp, type Session } from './helpers';

let app: FastifyInstance;
let prisma: PrismaClient;
let redis: Redis;
let s: Session;

beforeAll(async () => {
  ({ app, prisma, redis } = await setupTestApp());
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  redis.disconnect();
});
beforeEach(async () => {
  await resetDb(prisma);
  await createAdmin(prisma);
  s = await login(app);
});

const get = (url: string) => app.inject({ method: 'GET', url, headers: authed(s, false) });
const send = (method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: authed(s), ...(payload && { payload }) });

const GOOD = {
  steps: [
    { id: 'a', type: 'send_text', text: 'Oi {{nome}}' },
    {
      id: 'c',
      type: 'create_charge',
      amountCents: 1000,
      customerEmail: 'a@b.com',
      selection: { mode: 'AUTOMATIC' },
    },
    { id: 'e', type: 'wait_payment', timeoutSeconds: 600 },
  ],
};

async function conv() {
  const account = await prisma.account.create({
    data: { name: 'Loja', connectionType: 'WHATSAPP_WEB', status: 'CONNECTED' },
  });
  const c = await prisma.conversation.create({
    data: {
      accountId: account.id,
      remoteJid: '5511977776666@s.whatsapp.net',
      phoneE164: '+5511977776666',
      title: 'Cliente',
      lastMessageAt: new Date(),
    },
  });
  return { account, c };
}

describe('API de fluxos', () => {
  it('exige login', async () => {
    expect((await app.inject({ method: 'GET', url: '/flows' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/flow-runs' })).statusCode).toBe(401);
  });

  it('cria, normaliza palavras-chave, recusa passos inválidos e versiona ao editar', async () => {
    const r = await send('POST', '/flows', {
      name: 'Venda',
      keywords: ['Quero o CURSO!', 'quero o curso', 'Informação'],
      definition: GOOD,
    });
    expect(r.statusCode).toBe(201);
    const f = r.json().flow;
    expect(f).toMatchObject({
      status: 'DRAFT',
      version: 1,
      keywords: ['quero o curso', 'informacao'],
      problems: [],
    });
    expect(
      (
        await send('POST', '/flows', {
          name: 'X',
          definition: { steps: [{ id: 'a', type: 'hack' }] },
        })
      ).statusCode,
    ).toBe(400);
    expect((await send('POST', '/flows', { name: 'Xx' })).statusCode).toBe(201); // rascunho vazio é permitido
    const up = await send('PATCH', `/flows/${f.id}`, {
      name: 'Venda 2',
      definition: { steps: [GOOD.steps[0]] },
    });
    expect(up.json().flow).toMatchObject({ name: 'Venda 2', version: 2 });
    expect((await get('/flows')).json().items).toHaveLength(2);
  });

  it('só ativa fluxo válido e com palavra-chave; ativo não aceita edição que o quebre', async () => {
    const bad = (
      await send('POST', '/flows', {
        name: 'Ruim',
        keywords: ['oi'],
        definition: {
          steps: [{ id: 'p', type: 'send_payment', includeQr: true, includeCode: true }],
        },
      })
    ).json().flow;
    const r = await send('POST', `/flows/${bad.id}/status`, { status: 'ACTIVE' });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.message).toMatch(/Criar cobrança/);
    const nokw = (await send('POST', '/flows', { name: 'Sem palavra', definition: GOOD })).json()
      .flow;
    expect((await send('POST', `/flows/${nokw.id}/status`, { status: 'ACTIVE' })).statusCode).toBe(
      422,
    );
    const ok = (
      await send('POST', '/flows', { name: 'Bom', keywords: ['curso'], definition: GOOD })
    ).json().flow;
    expect(
      (await send('POST', `/flows/${ok.id}/status`, { status: 'ACTIVE' })).json().flow.status,
    ).toBe('ACTIVE');
    expect((await send('PATCH', `/flows/${ok.id}`, { definition: { steps: [] } })).statusCode).toBe(
      422,
    );
    expect((await send('PATCH', `/flows/${ok.id}`, { keywords: [] })).statusCode).toBe(422);
    expect(
      (await send('POST', `/flows/${ok.id}/status`, { status: 'PAUSED' })).json().flow.status,
    ).toBe('PAUSED');
  });

  it('início manual cria a execução (uma por conversa), lista, detalha e cancela', async () => {
    const { c } = await conv();
    const f = (
      await send('POST', '/flows', { name: 'Bom', keywords: ['curso'], definition: GOOD })
    ).json().flow;
    expect((await send('POST', `/flows/${f.id}/start`, { conversationId: c.id })).statusCode).toBe(
      409,
    ); // ainda rascunho
    await send('POST', `/flows/${f.id}/status`, { status: 'ACTIVE' });
    const start = await send('POST', `/flows/${f.id}/start`, { conversationId: c.id });
    expect(start.statusCode).toBe(202);
    const again = await send('POST', `/flows/${f.id}/start`, { conversationId: c.id });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('FLOW_BUSY');
    const runs = (await get(`/flow-runs?flowId=${f.id}`)).json().items;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: 'RUNNING',
      flowName: 'Bom',
      contact: 'Cliente',
      startedBy: 'manual',
    });
    const det = (await get(`/flow-runs/${start.json().runId}`)).json();
    expect(det.run.variables).toMatchObject({ nome: 'Cliente' });
    expect((await send('POST', `/flow-runs/${start.json().runId}/cancel`)).statusCode).toBe(200);
    expect((await send('POST', `/flow-runs/${start.json().runId}/cancel`)).statusCode).toBe(409);
    expect((await get('/flow-runs?status=CANCELED')).json().items).toHaveLength(1);
  });

  it('exclui só fluxo sem execuções', async () => {
    const { c } = await conv();
    const a = (
      await send('POST', '/flows', { name: 'Aa', keywords: ['a1'], definition: GOOD })
    ).json().flow;
    expect((await send('DELETE', `/flows/${a.id}`)).statusCode).toBe(200);
    const b = (
      await send('POST', '/flows', { name: 'Bb', keywords: ['b1'], definition: GOOD })
    ).json().flow;
    await send('POST', `/flows/${b.id}/status`, { status: 'ACTIVE' });
    await send('POST', `/flows/${b.id}/start`, { conversationId: c.id });
    expect((await send('DELETE', `/flows/${b.id}`)).statusCode).toBe(409);
  });
});
