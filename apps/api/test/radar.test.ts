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
const send = (method: 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: authed(s), ...(payload && { payload }) });

async function seed() {
  const account = await prisma.account.create({
    data: { name: 'Loja', connectionType: 'WHATSAPP_WEB', status: 'CONNECTED' },
  });
  const n = await send('POST', '/radar/niches', { name: 'Radar Perfumes', minDiscountPct: 20 });
  expect(n.statusCode).toBe(201);
  const nicheId = n.json().niche.id as string;
  const g = await send('POST', '/radar/destinations', {
    nicheId,
    kind: 'GROUP',
    accountId: account.id,
    name: 'Grupo A',
    jid: '120363000000000001@g.us',
  });
  expect(g.statusCode).toBe(201);
  return { account, nicheId, destId: g.json().id as string };
}
const product = (nicheId: string, over: object = {}) => ({
  nicheId,
  title: 'Perfume Teste 100ml',
  url: 'https://produto.mercadolivre.com.br/MLB-123-perfume',
  imageUrl: 'https://http2.mlstatic.com/x.jpg',
  priceCents: 8000,
  previousPriceCents: 10000,
  ...over,
});

describe('Radar API', () => {
  it('exige autenticação', async () => {
    const r = await app.inject({ method: 'GET', url: '/radar/dashboard' });
    expect(r.statusCode).toBe(401);
  });

  it('configurações: padrões e atualização validada', async () => {
    const r = await get('/radar/settings');
    expect(r.json().settings.minIntervalMinutes).toBe(10);
    expect(r.json().settings.maxPerDay).toBe(30);
    const p = await send('PATCH', '/radar/settings', { maxPerHour: 3 });
    expect(p.json().settings.maxPerHour).toBe(3);
    expect((await send('PATCH', '/radar/settings', { maxPerHour: -1 })).statusCode).toBe(400);
  });

  it('fonte Mercado Livre aparece como não pronta', async () => {
    const r = await get('/radar/sources');
    const ml = r.json().items.find((x: { id: string }) => x.id === 'mercadolivre');
    expect(ml.ready).toBe(false);
  });

  it('destino de grupo exige jid; duplicado é recusado', async () => {
    const { account, nicheId } = await seed();
    const bad = await send('POST', '/radar/destinations', {
      nicheId,
      kind: 'GROUP',
      accountId: account.id,
      name: 'X',
    });
    expect(bad.statusCode).toBe(400);
    const dup = await send('POST', '/radar/destinations', {
      nicheId,
      kind: 'GROUP',
      accountId: account.id,
      name: 'Grupo B',
      jid: '120363000000000001@g.us',
    });
    expect(dup.statusCode).toBe(409);
    const list = await get('/radar/destinations');
    expect(list.json().items[0].verified).toBe(false);
  });

  it('oferta com desconto confiável, link de afiliado, aprovação e fila', async () => {
    const { nicheId, destId } = await seed();
    const add = await send('POST', '/radar/products', product(nicheId));
    expect(add.statusCode).toBe(201);
    const offer = add.json().offer;
    expect(offer.discountPct).toBe(20);
    expect(offer.status).toBe('NEEDS_LINK');

    // aprovar sem link não é possível
    expect(
      (await send('POST', `/radar/offers/${offer.id}/approve`)).statusCode,
    ).toBeGreaterThanOrEqual(409);

    const bad = await send('POST', `/radar/products/${offer.product.id}/links`, { url: 'ftp://x' });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    const link = await send('POST', `/radar/products/${offer.product.id}/links`, {
      url: 'https://mercadolivre.com/sec/abc123',
    });
    expect(link.statusCode).toBe(200);
    expect(link.json().offer.product.affiliateUrl).toBe('https://mercadolivre.com/sec/abc123');

    const ap = await send('POST', `/radar/offers/${offer.id}/approve`);
    expect(ap.statusCode).toBe(200);
    expect(ap.json().offer.status).toBe('APPROVED');

    const q = await send('POST', `/radar/offers/${offer.id}/enqueue`, { destinationIds: [destId] });
    expect(q.statusCode).toBe(201);
    const posts = await get('/radar/posts?status=QUEUED');
    expect(posts.json().items).toHaveLength(1);
    // enfileirar de novo não duplica
    await send('POST', `/radar/offers/${offer.id}/enqueue`, { destinationIds: [destId] });
    expect(await prisma.radarPost.count()).toBe(1);

    const postId = posts.json().items[0].id;
    expect((await send('POST', `/radar/posts/${postId}/cancel`)).statusCode).toBe(200);
    expect((await get('/radar/posts?status=CANCELED')).json().items).toHaveLength(1);
    const hist = await get('/radar/history');
    expect(hist.json().items.length).toBeGreaterThan(0);
  });

  it('oferta abaixo do desconto mínimo / sem preço anterior não é aprovável', async () => {
    const { nicheId } = await seed();
    const r = await send('POST', '/radar/products', product(nicheId, { previousPriceCents: null }));
    expect(r.json().offer.discountPct).toBeNull();
    expect(['BLOCKED', 'PENDING_REVIEW', 'NEEDS_LINK']).toContain(r.json().offer.status);
    const id = r.json().offer.id;
    expect((await send('POST', `/radar/offers/${id}/approve`)).statusCode).toBeGreaterThanOrEqual(
      409,
    );
  });

  it('filtros de ofertas e pausa de nicho', async () => {
    const { nicheId } = await seed();
    await send('POST', '/radar/products', product(nicheId));
    expect((await get(`/radar/offers?nicheId=${nicheId}&minDiscount=25`)).json().total).toBe(0);
    expect((await get(`/radar/offers?nicheId=${nicheId}&minDiscount=10`)).json().total).toBe(1);
    expect(
      (await send('POST', `/radar/niches/${nicheId}/pause`, { paused: true })).statusCode,
    ).toBe(200);
    expect((await prisma.radarNiche.findUniqueOrThrow({ where: { id: nicheId } })).paused).toBe(
      true,
    );
  });

  it('importação em lote: link curto de afiliado, linhas ruins não derrubam as boas', async () => {
    const { nicheId } = await seed();
    const r = await send('POST', '/radar/products/import', {
      items: [
        product(nicheId, {
          url: 'https://meli.la/2S9TWdD',
          affiliateUrl: 'https://meli.la/2S9TWdD',
        }),
        product(nicheId, {
          url: 'https://produto.mercadolivre.com.br/MLB-9-b',
          affiliateUrl: 'http://x',
        }),
      ],
    });
    expect(r.statusCode).toBe(201);
    const [a, b] = r.json().results;
    expect(a.ok).toBe(true);
    expect(a.status).toBe('PENDING_REVIEW');
    expect(b.ok).toBe(false);
  });

  it('programar tudo: previsão não grava; confirmar enfileira só o que cabe', async () => {
    const { nicheId, destId } = await seed();
    await send('PATCH', '/radar/settings', { maxDataAgeMinutes: 1440 });
    const add = await send('POST', '/radar/products', product(nicheId));
    const offer = add.json().offer;
    await send('POST', `/radar/products/${offer.product.id}/links`, { url: 'https://meli.la/abc' });
    await send('POST', `/radar/offers/${offer.id}/approve`);
    const dry = await send('POST', '/radar/schedule', { dryRun: true });
    expect(dry.statusCode).toBe(200);
    expect(dry.json().items[0].reason).toBeNull();
    expect(await prisma.radarPost.count()).toBe(0);
    const real = await send('POST', '/radar/schedule', {});
    expect(real.json().scheduled).toBe(1);
    expect(await prisma.radarPost.count({ where: { destinationId: destId } })).toBe(1);
    expect((await send('POST', '/radar/schedule', {})).statusCode).toBe(409);
  });

  it('banco de ofertas: lista com histórico e republica só com preço reconfirmado', async () => {
    const { nicheId } = await seed();
    const add = await send('POST', '/radar/products', product(nicheId));
    const offer = add.json().offer;
    await send('POST', `/radar/products/${offer.product.id}/links`, { url: 'https://meli.la/abc' });
    const bank = await get(`/radar/bank?nicheId=${nicheId}`);
    expect(bank.json().items).toHaveLength(1);
    expect(bank.json().items[0].publishedCount).toBe(0);
    expect((await get('/radar/bank?sort=never')).json().items).toHaveLength(1);

    const bad = await send('POST', '/radar/bank/republish', {
      items: [{ productId: offer.product.id }],
    });
    expect(bad.statusCode).toBe(400);
    const ok = await send('POST', '/radar/bank/republish', {
      items: [{ productId: offer.product.id, priceCents: 7500, previousPriceCents: 10000 }],
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().results[0]).toMatchObject({ ok: true, status: 'APPROVED' });
    const fresh = await prisma.radarProduct.findUniqueOrThrow({ where: { id: offer.product.id } });
    expect(fresh.priceCents).toBe(7500);
  });

  it('painel responde sem números inventados', async () => {
    await seed();
    const r = await get('/radar/dashboard');
    expect(r.statusCode).toBe(200);
    expect(r.json().results.available).toBe(false);
  });
});
