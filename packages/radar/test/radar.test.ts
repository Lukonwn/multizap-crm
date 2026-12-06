import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrisma, type PrismaClient, type RadarNiche } from '@multizap/database';
import { calcDiscountPct, checkAffiliateUrl, renderRadarTemplate } from '@multizap/shared';
import {
  AffiliateEngine,
  DealIntelligenceEngine,
  DiscoveryEngine,
  PublishingEngine,
  buildMessage,
  dashboard,
  evaluate,
  failPost,
  getSettings,
  markPostSent,
  planSlots,
  scheduleAll,
  updateSettings,
} from '../src';

const prisma: PrismaClient = createPrisma(process.env.TEST_DATABASE_URL!);
afterAll(() => prisma.$disconnect());

let t: Date;
let dispatched: string[];
let discovery: DiscoveryEngine;
let intel: DealIntelligenceEngine;
let pub: PublishingEngine;
let niche: RadarNiche;
let group: { id: string };
let channel: { id: string };
let seq = 0;
const T0 = '2026-12-08T15:00:00Z'; // 12:00 em São Paulo

beforeEach(async () => {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(
    `TRUNCATE ${tables.map((x) => `"${x.tablename}"`).join(', ')} CASCADE`,
  );
  t = new Date(T0);
  dispatched = [];
  seq = 0;
  discovery = new DiscoveryEngine(prisma, () => t);
  intel = new DealIntelligenceEngine(prisma, () => t);
  pub = new PublishingEngine({
    prisma,
    now: () => t,
    dispatch: async (p) => void dispatched.push(p.id),
  });
  const acc = await prisma.account.create({
    data: { name: 'Loja', connectionType: 'WHATSAPP_WEB', status: 'CONNECTED' },
  });
  niche = await prisma.radarNiche.create({
    data: {
      name: 'Radar Perfumes',
      slug: 'radar-perfumes',
      keywords: ['perfume'],
      excludeKeywords: ['amostra'],
    },
  });
  group = await prisma.radarDestination.create({
    data: { nicheId: niche.id, kind: 'GROUP', accountId: acc.id, name: 'Grupo', jid: '1203@g.us' },
  });
  channel = await prisma.radarDestination.create({
    data: {
      nicheId: niche.id,
      kind: 'CHANNEL',
      accountId: acc.id,
      name: 'Canal',
      jid: '1203@newsletter',
    },
  });
  // limites folgados por padrão; cada teste aperta o que quer
  await updateSettings(prisma, { minIntervalMinutes: 0, maxPerHour: 100, maxPerDay: 1000 });
});

/** Cria produto com link de afiliado, aprova e devolve a oferta. */
async function offer(price = 8000, prev: number | null = 10000, title = 'Perfume Importado 100ml') {
  const n = ++seq;
  const { offer: o } = await discovery.addManual({
    nicheId: niche.id,
    title: `${title} ${n}`,
    url: `https://loja.example/produto-${n}`,
    imageUrl: `https://img.example/${n}.jpg`,
    priceCents: price,
    previousPriceCents: prev,
    category: 'Perfumaria',
    affiliateUrl: `https://afiliado.example/r/${n}`,
  });
  return o;
}
async function approved(price?: number, prev?: number | null) {
  const o = await offer(price, prev);
  await intel.decide(o.id, 'approve');
  return o.id;
}
const finish = async (id: string, ok = true) => {
  if (ok) await markPostSent(prisma, id, 'wa-1', t);
  else await failPost(prisma, id, 'falhou', t);
};
const minutes = (n: number) => (t = new Date(t.getTime() + n * 60_000));

describe('desconto e validação', () => {
  it('calcula o desconto só com preço anterior confiável', () => {
    expect(calcDiscountPct(10000, 8000)).toBe(20);
    expect(calcDiscountPct(15000, 9999)).toBe(33.34);
    expect(calcDiscountPct(null, 8000)).toBeNull();
    expect(calcDiscountPct(8000, 8000)).toBeNull();
    expect(calcDiscountPct(8000, 10000)).toBeNull();
    expect(calcDiscountPct(10000, 0)).toBeNull();
  });

  it('perfumes, sem limite de preço e mínimo de 20%: 20% passa, 19,99% é rejeitado', async () => {
    expect((await offer(8000, 10000)).status).toBe('PENDING_REVIEW'); // 20%
    const low = await offer(8001, 10000); // 19,99%
    expect(low.status).toBe('REJECTED');
    expect((low.validation as { reasons: { code: string }[] }).reasons[0]!.code).toBe(
      'min_discount',
    );
    expect(Number((await offer(100, 100000)).discountPct)).toBe(99.9);
  });

  it('dados insuficientes ficam bloqueados (nada é inventado)', async () => {
    const noPrev = await offer(8000, null);
    expect(noPrev.status).toBe('BLOCKED');
    expect(noPrev.discountPct).toBeNull();
    const same = await offer(8000, 8000);
    expect(same.status).toBe('BLOCKED');
    await expect(intel.decide(noPrev.id, 'approve')).rejects.toMatchObject({
      code: 'NOT_APPROVABLE',
    });
    const ev = evaluate(
      {
        title: 'Perfume X',
        url: 'http://inseguro.example/x',
        priceCents: 8000,
        previousPriceCents: 10000,
        category: null,
        sellerName: null,
        condition: null,
        fetchedAt: t,
        imageUrl: null,
      },
      { ...niche, minDiscountPct: niche.minDiscountPct },
      { hasLink: true, now: t, maxDataAgeMinutes: 180 },
    );
    expect(ev.status).toBe('BLOCKED');
    expect(ev.reasons.map((r) => r.code)).toEqual(expect.arrayContaining(['url', 'no_image']));
  });

  it('palavras, categoria, preço e vendedor do nicho', async () => {
    await prisma.radarNiche.update({
      where: { id: niche.id },
      data: {
        categories: ['perfumaria'],
        maxPriceCents: 9000,
        blockedSellers: ['Vendedor Ruim'],
      },
    });
    const mk = (over: Record<string, unknown>) =>
      discovery.addManual({
        nicheId: niche.id,
        title: 'Perfume Bom',
        url: `https://loja.example/p-${++seq}`,
        imageUrl: 'https://img.example/a.jpg',
        priceCents: 8000,
        previousPriceCents: 12000,
        category: 'Perfumaria',
        affiliateUrl: `https://afiliado.example/r/${seq}`,
        ...over,
      });
    expect((await mk({})).offer.status).toBe('PENDING_REVIEW');
    expect((await mk({ title: 'Amostra de perfume' })).offer.status).toBe('REJECTED');
    expect((await mk({ title: 'Sabonete' })).offer.status).toBe('REJECTED'); // sem palavra-chave
    expect((await mk({ category: 'Eletrônicos' })).offer.status).toBe('REJECTED');
    expect((await mk({ category: null })).offer.status).toBe('BLOCKED');
    expect((await mk({ priceCents: 9500, previousPriceCents: 20000 })).offer.status).toBe(
      'REJECTED',
    );
    expect((await mk({ sellerName: 'vendedor ruim' })).offer.status).toBe('REJECTED');
  });

  it('sem link de afiliado a oferta aguarda o link; link comum não é aceito como afiliado', async () => {
    const { product, offer: o } = await discovery.addManual({
      nicheId: niche.id,
      title: 'Perfume Sem Link',
      url: 'https://loja.example/sem-link',
      imageUrl: 'https://img.example/s.jpg',
      priceCents: 8000,
      previousPriceCents: 10000,
    });
    expect(o.status).toBe('NEEDS_LINK');
    const aff = new AffiliateEngine(prisma);
    await expect(aff.attach(product.id, 'https://loja.example/sem-link')).rejects.toMatchObject({
      code: 'INVALID_LINK',
    });
    await expect(aff.attach(product.id, 'http://afiliado.example/x')).rejects.toMatchObject({
      code: 'INVALID_LINK',
    });
    await aff.attach(product.id, 'https://afiliado.example/r/ok');
    expect((await intel.upsertOffer(product.id)).status).toBe('PENDING_REVIEW');
    expect(checkAffiliateUrl('https://u:p@x.example/a')).toMatch(/usuário/);
  });

  it('proteção contra duplicados: mesmo produto e preço não cria outra oferta; republicar só com preço menor', async () => {
    const o1 = await offer();
    const again = await discovery.addManual({
      nicheId: niche.id,
      title: 'Perfume Importado 100ml 1',
      url: 'https://loja.example/produto-1',
      imageUrl: 'https://img.example/1.jpg',
      priceCents: 8000,
      previousPriceCents: 10000,
      category: 'Perfumaria',
    });
    expect(again.offer.id).toBe(o1.id);
    expect(await prisma.radarOffer.count()).toBe(1);
    // publica e tenta de novo, com o mesmo preço e depois com preço menor
    await intel.decide(o1.id, 'approve');
    await pub.enqueue(o1.id, [group.id]);
    const { claimed } = await pub.tick();
    await finish(claimed[0]!);
    minutes(5);
    const same = await discovery.addManual({
      nicheId: niche.id,
      title: 'Perfume Importado 100ml 1',
      url: 'https://loja.example/produto-1',
      imageUrl: 'https://img.example/1.jpg',
      priceCents: 8000,
      previousPriceCents: 10000,
      category: 'Perfumaria',
    });
    expect(same.offer.status).toBe('REJECTED');
    expect(JSON.stringify(same.offer.validation)).toContain('duplicate');
    const cheaper = await discovery.confirmPrice(same.product.id, {
      priceCents: 7000,
      previousPriceCents: 10000,
    });
    const o2 = await prisma.radarOffer.findUniqueOrThrow({ where: { id: cheaper.offerId } });
    expect(o2.status).toBe('PENDING_REVIEW');
    expect(o2.id).not.toBe(o1.id);
  });

  it('mudança de preço expira a oferta antiga e cancela o que estava na fila', async () => {
    const id = await approved();
    await pub.enqueue(id, [group.id]);
    const post = await prisma.radarPost.findFirstOrThrow();
    const product = await prisma.radarProduct.findFirstOrThrow();
    await discovery.confirmPrice(product.id, { priceCents: 7000, previousPriceCents: 10000 });
    expect((await prisma.radarOffer.findUniqueOrThrow({ where: { id } })).status).toBe('EXPIRED');
    expect((await prisma.radarPost.findUniqueOrThrow({ where: { id: post.id } })).status).toBe(
      'CANCELED',
    );
  });
});

describe('mensagem', () => {
  it('monta o modelo padrão sem inventar nada e recusa dado faltando', async () => {
    const id = await approved();
    const text = await pub.renderFor(id);
    expect(text).toBe(
      [
        '✨ Perfume Importado 100ml 1',
        '',
        '💰 De: R$ 100,00',
        '🔥 Por: R$ 80,00',
        '😱 20% OFF',
        '',
        '🏷️ OFERTA DISPONÍVEL!',
        '',
        '👇 ACESSE AQUI:',
        'https://afiliado.example/r/1',
        '',
        '⚠️ Preço e disponibilidade podem mudar sem aviso.',
      ].join('\n'),
    );
    expect(() =>
      buildMessage({
        title: 'x',
        priceCents: 100,
        previousPriceCents: null,
        discountPct: null,
        link: 'https://a.b/c',
      }),
    ).toThrow();
    expect(renderRadarTemplate('Oi {{nada}}!', {})).toBe('Oi !');
  });

  it('edição manual exige o link de afiliado e vale para publicações na fila', async () => {
    const id = await approved();
    await pub.enqueue(id, [group.id]);
    await expect(pub.editMessage(id, 'Texto sem link')).rejects.toMatchObject({
      code: 'NO_LINK_IN_TEXT',
    });
    await pub.editMessage(id, 'Olha só! https://afiliado.example/r/1');
    expect((await prisma.radarPost.findFirstOrThrow()).messageText).toBe(
      'Olha só! https://afiliado.example/r/1',
    );
  });
});

describe('fila e limites', () => {
  it('publicação simultânea (grupo + canal) conta como UMA publicação e ignora o intervalo entre os dois', async () => {
    await updateSettings(prisma, { minIntervalMinutes: 10, maxPerHour: 1 });
    const id = await approved();
    const r = await pub.enqueue(id); // todos os destinos do nicho
    expect(r.created).toHaveLength(2);
    const { claimed } = await pub.tick();
    expect(claimed).toHaveLength(2);
    expect(dispatched).toHaveLength(2);
    // segunda oferta: bloqueada pelo intervalo e pelo limite por hora
    const id2 = await approved();
    await pub.enqueue(id2);
    expect((await pub.tick()).claimed).toHaveLength(0);
    expect(
      (await prisma.radarPost.findFirstOrThrow({ where: { offerId: id2 } })).waitingReason,
    ).toMatch(/Global/);
  });

  it('publicação individual: só no destino escolhido; idempotente; destino de outro nicho é recusado', async () => {
    const id = await approved();
    await pub.enqueue(id, [channel.id]);
    expect(await prisma.radarPost.count()).toBe(1);
    const again = await pub.enqueue(id, [channel.id]);
    expect(again.created).toHaveLength(0);
    expect(again.skipped).toEqual([channel.id]);
    const other = await prisma.radarNiche.create({
      data: { name: 'Radar Tech', slug: 'radar-tech' },
    });
    const acc = await prisma.account.findFirstOrThrow();
    const foreign = await prisma.radarDestination.create({
      data: { nicheId: other.id, kind: 'GROUP', accountId: acc.id, name: 'Outro', jid: '999@g.us' },
    });
    await expect(pub.enqueue(id, [foreign.id])).rejects.toMatchObject({ code: 'BAD_DESTINATION' });
    const pending = await offer();
    await expect(pub.enqueue(pending.id, [group.id])).rejects.toMatchObject({
      code: 'NOT_APPROVED',
    });
  });

  it('intervalo mínimo (10 min) e limite por hora (2) valem juntos; aumentar o limite libera respeitando o intervalo', async () => {
    await updateSettings(prisma, { minIntervalMinutes: 10, maxPerHour: 2 });
    const ids = [await approved(), await approved(), await approved()];
    for (const id of ids) await pub.enqueue(id, [group.id]);

    let r = await pub.tick();
    expect(r.claimed).toHaveLength(1); // só 1 por vez (intervalo)
    await finish(r.claimed[0]!);
    expect((await pub.tick()).claimed).toHaveLength(0);

    minutes(10);
    r = await pub.tick();
    expect(r.claimed).toHaveLength(1);
    await finish(r.claimed[0]!);

    minutes(10); // intervalo ok, mas já são 2 na última hora
    expect((await pub.tick()).claimed).toHaveLength(0);
    expect(
      (await prisma.radarPost.findFirstOrThrow({ where: { status: 'QUEUED' } })).waitingReason,
    ).toMatch(/2 por hora/);

    await updateSettings(prisma, { maxPerHour: 6 }); // subir o limite libera, ainda com 10 min de intervalo
    r = await pub.tick();
    expect(r.claimed).toHaveLength(1);
  });

  it('limite diário é teto: não obriga a publicar e volta no dia seguinte', async () => {
    await updateSettings(prisma, { maxPerDay: 2 });
    const ids = [await approved(), await approved(), await approved()];
    for (const id of ids) await pub.enqueue(id, [group.id]);
    const r = await pub.tick();
    expect(r.claimed).toHaveLength(2);
    for (const c of r.claimed) await finish(c);
    minutes(120);
    expect((await pub.tick()).claimed).toHaveLength(0);
    expect(
      (await prisma.radarPost.findFirstOrThrow({ where: { status: 'QUEUED' } })).waitingReason,
    ).toMatch(/diário/);
    t = new Date('2026-12-09T15:00:00Z'); // outro dia
    await prisma.radarProduct.updateMany({ data: { fetchedAt: t } }); // preços reconfirmados no dia seguinte
    expect((await pub.tick()).claimed).toHaveLength(1);
  });

  it('limites do nicho e do destino valem além dos globais', async () => {
    await prisma.radarNiche.update({ where: { id: niche.id }, data: { maxPerHour: 1 } });
    const [a, b] = [await approved(), await approved()];
    await pub.enqueue(a, [group.id]);
    await pub.enqueue(b, [group.id]);
    const r = await pub.tick();
    expect(r.claimed).toHaveLength(1);
    expect(
      (await prisma.radarPost.findFirstOrThrow({ where: { offerId: b } })).waitingReason,
    ).toMatch(/Nicho/);

    await prisma.radarNiche.update({ where: { id: niche.id }, data: { maxPerHour: null } });
    await prisma.radarDestination.update({ where: { id: group.id }, data: { maxPerHour: 1 } });
    expect((await pub.tick()).claimed).toHaveLength(0);
    expect(
      (await prisma.radarPost.findFirstOrThrow({ where: { offerId: b } })).waitingReason,
    ).toMatch(/Destino/);
    // o outro destino não é afetado pelo limite do primeiro
    await pub.enqueue(b, [channel.id]);
    expect((await pub.tick()).claimed).toHaveLength(1);
  });

  it('horário permitido (fuso de São Paulo)', async () => {
    await updateSettings(prisma, { allowedStartMin: 13 * 60, allowedEndMin: 22 * 60 }); // 12:00 está fora
    const id = await approved();
    await pub.enqueue(id, [group.id]);
    expect((await pub.tick()).claimed).toHaveLength(0);
    expect((await prisma.radarPost.findFirstOrThrow()).waitingReason).toMatch(/horário permitido/);
    t = new Date('2026-12-08T16:30:00Z'); // 13:30
    expect((await pub.tick()).claimed).toHaveLength(1);
  });

  it('pausa geral, de nicho e de destino; retomar libera', async () => {
    const [a, b] = [await approved(), await approved()];
    await pub.enqueue(a, [group.id]);
    await pub.enqueue(b, [channel.id]);

    await updateSettings(prisma, { paused: true });
    expect((await pub.tick()).claimed).toHaveLength(0);
    await updateSettings(prisma, { paused: false });

    await prisma.radarNiche.update({ where: { id: niche.id }, data: { paused: true } });
    expect((await pub.tick()).claimed).toHaveLength(0);
    await prisma.radarNiche.update({ where: { id: niche.id }, data: { paused: false } });

    await prisma.radarDestination.update({ where: { id: group.id }, data: { paused: true } });
    const r = await pub.tick();
    expect(r.claimed).toHaveLength(1); // só o canal
    expect(
      (await prisma.radarPost.findUniqueOrThrow({ where: { id: r.claimed[0]! } })).destinationId,
    ).toBe(channel.id);
    await prisma.radarDestination.update({ where: { id: group.id }, data: { paused: false } });
    expect((await pub.tick()).claimed).toHaveLength(1);
  });

  it('dois ciclos ao mesmo tempo nunca reservam a mesma publicação nem estouram o limite', async () => {
    await updateSettings(prisma, { maxPerHour: 2 });
    for (let i = 0; i < 5; i++) await pub.enqueue(await approved(), [group.id]);
    const runs = await Promise.all([pub.tick(), pub.tick(), pub.tick(), pub.tick()]);
    const claimed = runs.flatMap((r) => r.claimed);
    expect(new Set(claimed).size).toBe(claimed.length);
    expect(claimed).toHaveLength(2);
    expect(dispatched).toHaveLength(2);
  });

  it('falha: tenta de novo depois do intervalo e para no máximo de tentativas; sucesso marca o destino como verificado', async () => {
    await updateSettings(prisma, { maxAttempts: 2, retryDelayMinutes: 15 });
    const id = await approved();
    await pub.enqueue(id, [group.id]);
    let r = await pub.tick();
    await finish(r.claimed[0]!, false);
    let post = await prisma.radarPost.findFirstOrThrow();
    expect(post).toMatchObject({ status: 'QUEUED', attempts: 1 });
    expect((await pub.tick()).claimed).toHaveLength(0); // espera o intervalo da retentativa
    minutes(16);
    r = await pub.tick();
    expect(r.claimed).toHaveLength(1);
    await finish(r.claimed[0]!, false);
    post = await prisma.radarPost.findFirstOrThrow();
    expect(post.status).toBe('FAILED');
    expect(
      (await prisma.radarDestination.findUniqueOrThrow({ where: { id: group.id } })).verifiedAt,
    ).toBeNull();
    await pub.retry(post.id);
    minutes(1);
    r = await pub.tick();
    await finish(r.claimed[0]!);
    expect((await prisma.radarPost.findFirstOrThrow()).status).toBe('SENT');
    expect(
      (await prisma.radarDestination.findUniqueOrThrow({ where: { id: group.id } })).verifiedAt,
    ).not.toBeNull();
  });

  it('recuperação após reinício: fila persiste; envio interrompido vira "resultado incerto" e NÃO é reenviado', async () => {
    const [a, b] = [await approved(), await approved()];
    await pub.enqueue(a, [group.id]);
    await pub.enqueue(b, [channel.id]);
    const first = (await pub.tick()).claimed; // reserva e "cai" antes do gateway responder
    expect(first.length).toBeGreaterThan(0);
    // novo processo (instância nova do motor), 11 minutos depois
    minutes(11);
    const reborn = new PublishingEngine({
      prisma,
      now: () => t,
      dispatch: async (p) => void dispatched.push(p.id),
    });
    const r = await reborn.tick();
    const stuck = await prisma.radarPost.findMany({ where: { id: { in: first } } });
    expect(stuck.every((p) => p.status === 'FAILED' && /incerto/.test(p.error ?? ''))).toBe(true);
    expect(r.claimed.some((id) => first.includes(id))).toBe(false);
  });

  it('manual assistido: só vira "publicada" quando você confirma', async () => {
    const acc = await prisma.account.findFirstOrThrow();
    const noJid = await prisma.radarDestination.create({
      data: {
        nicheId: niche.id,
        kind: 'CHANNEL',
        accountId: acc.id,
        name: 'Canal sem endereço',
        inviteCode: 'abc',
      },
    });
    const id = await approved();
    await pub.enqueue(id, [noJid.id]);
    const post = await prisma.radarPost.findFirstOrThrow();
    expect(post.status).toBe('MANUAL');
    expect((await pub.tick()).claimed).toHaveLength(0);
    expect(
      (await prisma.radarPost.findUniqueOrThrow({ where: { id: post.id } })).sentAt,
    ).toBeNull();
    await pub.confirmManual(post.id);
    expect(await prisma.radarPost.findUniqueOrThrow({ where: { id: post.id } })).toMatchObject({
      status: 'SENT',
      providerMessageId: 'manual',
    });
  });

  it('dados desatualizados cancelam a publicação; remover da fila e agendar', async () => {
    const id = await approved();
    await pub.enqueue(id, [group.id]);
    minutes(181); // além de maxDataAgeMinutes (180)
    await pub.tick();
    expect((await prisma.radarPost.findFirstOrThrow()).status).toBe('CANCELED');
    expect((await prisma.radarOffer.findUniqueOrThrow({ where: { id } })).status).toBe('EXPIRED');

    const id2 = await approved();
    await pub.enqueue(id2, [group.id]);
    const p = await prisma.radarPost.findFirstOrThrow({ where: { offerId: id2 } });
    await pub.schedule(p.id, new Date(t.getTime() + 3_600_000));
    expect((await pub.tick()).claimed).toHaveLength(0);
    await pub.cancel(p.id);
    expect((await prisma.radarPost.findUniqueOrThrow({ where: { id: p.id } })).status).toBe(
      'CANCELED',
    );
  });

  it('máximo de ofertas selecionadas do nicho e aprovação automática', async () => {
    await prisma.radarNiche.update({
      where: { id: niche.id },
      data: { autoApprove: true, maxSelected: 1 },
    });
    expect((await offer()).status).toBe('APPROVED');
    const second = await offer();
    expect(second.status).toBe('PENDING_REVIEW');
    await expect(intel.decide(second.id, 'approve')).rejects.toMatchObject({
      code: 'MAX_SELECTED',
    });
  });
});

describe('painel e histórico', () => {
  it('números reais e histórico completo', async () => {
    const ids = [await approved(), await approved()];
    await offer(8001, 10000); // rejeitada
    for (const id of ids) await pub.enqueue(id, [group.id]);
    await updateSettings(prisma, { maxPerDay: 1, maxPerHour: 5 });
    const { claimed } = await pub.tick();
    await finish(claimed[0]!);
    const d = await dashboard(prisma, t);
    expect(d.totals).toMatchObject({
      products: 3,
      approved: 2,
      discarded: 1,
      published: 1,
      pending: 1,
      failed: 0,
      groupsActive: 1,
      channelsActive: 1,
    });
    expect(d.limits).toMatchObject({ dailyUsed: 1, dailyMax: 1, lastHour: 1 });
    expect(d.upcoming).toHaveLength(1);
    expect(d.results.available).toBe(false);
    expect(d.series.at(-1)!.count).toBe(1);
    const kinds = (await prisma.radarEvent.findMany()).map((e) => e.kind);
    expect(kinds).toEqual(
      expect.arrayContaining([
        'product.found',
        'offer.evaluated',
        'offer.approved',
        'post.queued',
        'post.sending',
        'post.sent',
      ]),
    );
    expect((await getSettings(prisma)).maxPerDay).toBe(1);
  });
});

describe('programar tudo', () => {
  const S = {
    minIntervalMinutes: 10,
    maxPerHour: 2,
    maxPerDay: 30,
    allowedStartMin: 0,
    allowedEndMin: 0,
    timezone: 'America/Sao_Paulo',
  };

  it('planSlots: intervalo, limite por hora e ordem', () => {
    const now = new Date(T0);
    const slots = planSlots(4, [], S, now).map((d) => d!.toISOString());
    const ms = slots.map((x) => new Date(x).getTime());
    for (let i = 1; i < ms.length; i++)
      expect(ms[i]! - ms[i - 1]!).toBeGreaterThanOrEqual(10 * 60_000);
    // no máximo 2 por hora
    expect(ms[2]! - ms[0]!).toBeGreaterThanOrEqual(60 * 60_000);
  });

  it('planSlots: respeita horário permitido e teto diário (empurra para o dia seguinte)', () => {
    const now = new Date('2026-12-08T22:00:00Z'); // 19:00 em São Paulo
    const s = {
      ...S,
      allowedStartMin: 8 * 60,
      allowedEndMin: 20 * 60,
      maxPerHour: 100,
      maxPerDay: 2,
    };
    const slots = planSlots(3, [], s, now);
    const hours = slots.map((d) =>
      Number(
        new Intl.DateTimeFormat('en-GB', {
          timeZone: s.timezone,
          hour: '2-digit',
          hourCycle: 'h23',
        }).format(d!),
      ),
    );
    expect(hours.every((h) => h >= 8 && h < 20)).toBe(true);
    const day = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: s.timezone }).format(d);
    expect(day(slots[2]!)).not.toBe(day(slots[0]!));
  });

  it('planSlots: considera o que já está na fila', () => {
    const now = new Date(T0);
    const busy = [new Date(now.getTime() + 5 * 60_000)];
    const [a] = planSlots(1, busy, S, now);
    expect(Math.abs(a!.getTime() - busy[0]!.getTime())).toBeGreaterThanOrEqual(10 * 60_000);
  });

  it('enfileira só ofertas aprovadas, uma por vez, e não duplica ao repetir', async () => {
    await updateSettings(prisma, {
      minIntervalMinutes: 10,
      maxPerHour: 2,
      maxPerDay: 30,
      maxDataAgeMinutes: 1440,
    });
    const a = await approved();
    const b = await approved();
    await offer(); // pendente: fica de fora
    const r = await scheduleAll(prisma, pub, {}, t);
    expect(r.scheduled).toBe(2);
    const posts = await prisma.radarPost.findMany({ orderBy: { scheduledFor: 'asc' } });
    expect([...new Set(posts.map((p) => p.offerId))]).toEqual([a, b]);
    expect(
      posts[2]!.scheduledFor.getTime() - posts[0]!.scheduledFor.getTime(),
    ).toBeGreaterThanOrEqual(10 * 60_000);
    await expect(scheduleAll(prisma, pub, {}, t)).rejects.toMatchObject({
      code: 'NOTHING_TO_SCHEDULE',
    });
  });

  it('avisa e não enfileira o que passa da validade do preço; dryRun não grava', async () => {
    await updateSettings(prisma, {
      minIntervalMinutes: 60,
      maxPerHour: 1,
      maxPerDay: 30,
      maxDataAgeMinutes: 90,
    });
    await approved();
    await approved();
    await approved();
    const dry = await scheduleAll(prisma, pub, { dryRun: true }, t);
    expect(await prisma.radarPost.count()).toBe(0);
    expect(dry.items.filter((i) => i.reason).length).toBeGreaterThan(0);
    const real = await scheduleAll(prisma, pub, {}, t);
    const ok = real.items.filter((i) => i.scheduled);
    expect(await prisma.radarPost.count()).toBe(ok.length * 2); // grupo + canal
    expect(ok.length).toBeLessThan(3);
  });
});

describe('republicar do banco de ofertas', () => {
  it('mesmo preço só volta depois do prazo anti-repetição, em nova rodada, sem mexer no histórico', async () => {
    const id = await approved();
    await pub.enqueue(id, [group.id]);
    await pub.tick();
    const post = await prisma.radarPost.findFirstOrThrow({ where: { offerId: id } });
    await finish(post.id);
    const offerRow = await prisma.radarOffer.findUniqueOrThrow({ where: { id } });

    // logo depois: repetição bloqueada
    const early = await discovery.confirmPrice(offerRow.productId, {
      priceCents: 8000,
      previousPriceCents: 10000,
    });
    const rejected = await prisma.radarOffer.findUniqueOrThrow({ where: { id: early.offerId } });
    expect(rejected.status).toBe('REJECTED');
    expect(rejected.id).not.toBe(id);

    // depois do prazo (7 dias): nova oferta, histórico da primeira intacto
    t = new Date(t.getTime() + 8 * 86_400_000);
    const later = await discovery.confirmPrice(offerRow.productId, {
      priceCents: 8000,
      previousPriceCents: 10000,
    });
    const again = await prisma.radarOffer.findUniqueOrThrow({ where: { id: later.offerId } });
    expect(again.status).toBe('PENDING_REVIEW');
    expect(again.id).not.toBe(id);
    expect(await prisma.radarPost.count({ where: { offerId: id, status: 'SENT' } })).toBe(1);
    await intel.decide(again.id, 'approve');
    const q = await pub.enqueue(again.id, [group.id]);
    expect(q.created).toHaveLength(1);
  });
});
