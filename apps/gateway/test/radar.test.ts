import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LockManager } from '../src/session/lock';
import { SessionManager } from '../src/session/manager';
import { RadarPublisher } from '../src/radar/publisher';
import { fetchProductImage, isPrivateAddress } from '../src/radar/image';
import { PublishingEngine, updateSettings } from '@multizap/radar';
import { FakeFactory, resetDb, testPrisma, testRedis } from './helpers';

const prisma = testPrisma();
const redis = testRedis();
let factory: FakeFactory;
let manager: SessionManager;
let accountId: string;
let engine: PublishingEngine;
let publisher: RadarPublisher;
let imageCalls: string[];
let claimed: { id: string; accountId: string }[];

const PNG = { data: Buffer.from('PNGDATA'), mimetype: 'image/png' };

beforeEach(async () => {
  await resetDb(prisma);
  imageCalls = [];
  claimed = [];
  factory = new FakeFactory();
  manager = new SessionManager(
    prisma,
    redis,
    factory,
    { clear: async () => undefined },
    new LockManager(redis, `t-${Math.random()}`),
    { backoffMs: [20] },
  );
  const a = await prisma.account.create({
    data: { name: 'Vendas', connectionType: 'WHATSAPP_WEB', status: 'CONNECTED' },
  });
  accountId = a.id;
  await prisma.integration.create({
    data: {
      accountId,
      provider: 'whatsapp-web',
      pairedAt: new Date(),
      credentialsEnc: new Uint8Array([1]),
    },
  });
  await manager.reconcile();
  factory.last(accountId).emit({ type: 'open', jid: '5511900000000@s.whatsapp.net' });
  await vi.waitFor(() => expect(manager.isOpen(accountId)).toBe(true));
  publisher = new RadarPublisher(prisma, manager, undefined, async (url) => {
    imageCalls.push(url);
    return PNG;
  });
  engine = new PublishingEngine({ prisma, dispatch: async (p) => void claimed.push(p) });
  await updateSettings(prisma, {
    minIntervalMinutes: 0,
    maxPerHour: 100,
    maxPerDay: 1000,
    allowedStartMin: 0,
    allowedEndMin: 1440,
  });
});
afterEach(() => manager.shutdown());
afterAll(async () => {
  await prisma.$disconnect();
  redis.disconnect();
});

async function setup(
  kind: 'GROUP' | 'CHANNEL' = 'GROUP',
  jid = kind === 'GROUP' ? '120363@g.us' : '120363@newsletter',
) {
  const niche = await prisma.radarNiche.create({ data: { name: 'Radar Perfumes', slug: 'rp' } });
  const dest = await prisma.radarDestination.create({
    data: { nicheId: niche.id, kind, accountId, name: 'Destino', jid },
  });
  const product = await prisma.radarProduct.create({
    data: {
      nicheId: niche.id,
      source: 'manual',
      externalId: 'x1',
      title: 'Perfume Teste',
      url: 'https://loja.example/p',
      imageUrl: 'https://img.example/p.jpg',
      priceCents: 8000,
      previousPriceCents: 10000,
    },
  });
  const link = await prisma.radarAffiliateLink.create({
    data: { productId: product.id, url: 'https://afiliado.example/r/1' },
  });
  const offer = await prisma.radarOffer.create({
    data: {
      productId: product.id,
      nicheId: niche.id,
      status: 'APPROVED',
      discountPct: 20,
      priceCents: 8000,
      previousPriceCents: 10000,
      affiliateLinkId: link.id,
      dedupeKey: `${niche.id}:${product.id}:8000`,
    },
  });
  await engine.enqueue(offer.id, [dest.id]);
  await engine.tick();
  return { niche, dest, product, offer, post: await prisma.radarPost.findFirstOrThrow() };
}

describe('publicação do Radar (gateway)', () => {
  it('publica em grupo com imagem e legenda; só vira "publicada" após o WhatsApp confirmar', async () => {
    const { post, dest } = await setup('GROUP');
    expect(post.status).toBe('SENDING');
    await publisher.send(post.id);
    const sent = factory.last(accountId).conn.sent;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ jid: '120363@g.us' });
    expect(sent[0]!.media).toMatchObject({ kind: 'image', mimetype: 'image/png' });
    expect(sent[0]!.text).toContain('https://afiliado.example/r/1');
    expect(sent[0]!.text).toContain('20% OFF');
    const after = await prisma.radarPost.findUniqueOrThrow({ where: { id: post.id } });
    expect(after).toMatchObject({ status: 'SENT', providerMessageId: 'WAMSG1' });
    expect(
      (await prisma.radarDestination.findUniqueOrThrow({ where: { id: dest.id } })).verifiedAt,
    ).not.toBeNull();
    await publisher.send(post.id); // segunda chamada não reenvia
    expect(factory.last(accountId).conn.sent).toHaveLength(1);
  });

  it('publica em canal (endereço @newsletter) pelo mesmo caminho, com adaptador próprio', async () => {
    const { post } = await setup('CHANNEL');
    await publisher.send(post.id);
    expect(factory.last(accountId).conn.sent[0]!.jid).toBe('120363@newsletter');
    expect((await prisma.radarPost.findUniqueOrThrow({ where: { id: post.id } })).status).toBe(
      'SENT',
    );
  });

  it('endereço incompatível com o tipo do destino falha sem enviar nada', async () => {
    const { post, dest } = await setup('GROUP');
    await prisma.radarDestination.update({
      where: { id: dest.id },
      data: { jid: '120363@newsletter' },
    });
    await publisher.send(post.id);
    expect(factory.last(accountId).conn.sent).toHaveLength(0);
    const after = await prisma.radarPost.findUniqueOrThrow({ where: { id: post.id } });
    expect(after.status).toBe('QUEUED'); // vai tentar de novo
    expect(after.error).toMatch(/endereço válido/);
  });

  it('falha do WhatsApp não marca como enviada e agenda nova tentativa', async () => {
    const { post } = await setup();
    factory.last(accountId).conn.sendError = new Error('timeout');
    await publisher.send(post.id);
    const after = await prisma.radarPost.findUniqueOrThrow({ where: { id: post.id } });
    expect(after).toMatchObject({ status: 'QUEUED', attempts: 1 });
    expect(after.sentAt).toBeNull();
    expect(after.error).toMatch(/timeout/);
  });

  it('instância desconectada: não envia, registra o motivo', async () => {
    const { post } = await setup();
    await prisma.account.update({ where: { id: accountId }, data: { status: 'DISCONNECTED' } });
    await publisher.send(post.id);
    expect(factory.last(accountId).conn.sent).toHaveLength(0);
    expect((await prisma.radarPost.findUniqueOrThrow({ where: { id: post.id } })).error).toMatch(
      /conectada/,
    );
  });

  it('pausa entre a reserva e o envio devolve à fila sem gastar tentativa nem enviar', async () => {
    const { post } = await setup();
    await updateSettings(prisma, { paused: true });
    await publisher.send(post.id);
    expect(factory.last(accountId).conn.sent).toHaveLength(0);
    expect(await prisma.radarPost.findUniqueOrThrow({ where: { id: post.id } })).toMatchObject({
      status: 'QUEUED',
      attempts: 0,
    });
  });

  it('preço que mudou depois da reserva não é publicado; imagem inválida falha', async () => {
    const { post, product } = await setup();
    await prisma.radarProduct.update({ where: { id: product.id }, data: { priceCents: 7000 } });
    await publisher.send(post.id);
    expect(factory.last(accountId).conn.sent).toHaveLength(0);
    expect((await prisma.radarPost.findUniqueOrThrow({ where: { id: post.id } })).error).toMatch(
      /preço/,
    );

    const bad = new RadarPublisher(prisma, manager, undefined, async () => {
      throw new Error('O arquivo do produto não é uma imagem JPEG, PNG ou WebP.');
    });
    await prisma.radarProduct.update({ where: { id: product.id }, data: { priceCents: 8000 } });
    await prisma.radarPost.update({ where: { id: post.id }, data: { status: 'SENDING' } });
    await bad.send(post.id);
    expect(factory.last(accountId).conn.sent).toHaveLength(0);
  });

  it('sincroniza grupos da instância e resolve canal pelo convite', async () => {
    const conn = factory.last(accountId).conn;
    conn.groups = [
      { jid: '111@g.us', name: 'Radar Perfumes', participants: 120 },
      { jid: '222@g.us', name: 'Outro', participants: 5 },
    ];
    await publisher.syncGroups(accountId);
    expect(
      (await prisma.radarKnownGroup.findMany({ orderBy: { jid: 'asc' } })).map((g) => g.name),
    ).toEqual(['Radar Perfumes', 'Outro']);
    conn.groups = [{ jid: '111@g.us', name: 'Radar Perfumes 2', participants: 121 }];
    await publisher.syncGroups(accountId);
    expect(await prisma.radarKnownGroup.count()).toBe(1);

    const { dest } = await setup('CHANNEL', '1@newsletter');
    await prisma.radarDestination.update({
      where: { id: dest.id },
      data: { jid: null, inviteCode: 'ABC123' },
    });
    await publisher.resolveChannel(dest.id);
    expect(
      (await prisma.radarDestination.findUniqueOrThrow({ where: { id: dest.id } })).lastError,
    ).toMatch(/não encontrado/);
    conn.channels.ABC123 = { jid: '999@newsletter', name: 'Canal Perfumes' };
    await publisher.resolveChannel(dest.id);
    expect(
      await prisma.radarDestination.findUniqueOrThrow({ where: { id: dest.id } }),
    ).toMatchObject({
      jid: '999@newsletter',
      lastError: null,
    });
  });
});

describe('download da imagem do produto', () => {
  const res = (
    body: string,
    type = 'image/jpeg',
    status = 200,
    headers: Record<string, string> = {},
  ) => new Response(body, { status, headers: { 'content-type': type, ...headers } });
  const resolve = async () => ['93.184.216.34'];

  it('aceita imagem https; recusa http, tipo errado, endereço privado, tamanho excessivo e redirecionamento ruim', async () => {
    const ok = await fetchProductImage('https://img.example/a.jpg', {
      fetchImpl: (async () => res('IMG')) as never,
      resolve,
    });
    expect(ok.mimetype).toBe('image/jpeg');
    await expect(fetchProductImage('http://img.example/a.jpg', { resolve })).rejects.toThrow(
      /https/,
    );
    await expect(
      fetchProductImage('https://img.example/a', {
        fetchImpl: (async () => res('x', 'text/html')) as never,
        resolve,
      }),
    ).rejects.toThrow(/imagem/);
    await expect(
      fetchProductImage('https://interno.example/a.jpg', { resolve: async () => ['10.0.0.5'] }),
    ).rejects.toThrow(/não permitido/);
    await expect(fetchProductImage('https://169.254.169.254/x.jpg')).rejects.toThrow(
      /não permitido/,
    );
    await expect(
      fetchProductImage('https://img.example/big.jpg', {
        fetchImpl: (async () =>
          res('x', 'image/jpeg', 200, { 'content-length': String(9 * 1024 * 1024) })) as never,
        resolve,
      }),
    ).rejects.toThrow(/grande/);
    let n = 0;
    await expect(
      fetchProductImage('https://img.example/r.jpg', {
        fetchImpl: (async () =>
          n++ === 0
            ? res('', 'image/jpeg', 302, { location: 'https://127.0.0.1/x.jpg' })
            : res('IMG')) as never,
        resolve: async (h) => (h === 'img.example' ? ['93.184.216.34'] : ['127.0.0.1']),
      }),
    ).rejects.toThrow(/não permitido/);
    expect(isPrivateAddress('172.20.1.1')).toBe(true);
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('::1')).toBe(true);
  });
});
