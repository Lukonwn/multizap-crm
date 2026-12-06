import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '@multizap/database';
import {
  AffiliateEngine,
  DealIntelligenceEngine,
  DiscoveryEngine,
  PublishingEngine,
  RadarError,
  scheduleAll,
  dashboard,
  getSettings,
  history,
  listSources,
  logEvent,
  updateSettings,
} from '@multizap/radar';
import {
  radarDestinationInput,
  radarDestinationUpdate,
  radarNicheInput,
  radarNicheUpdate,
  radarProductImport,
  radarProductInput,
  radarSettingsUpdate,
  slugify,
} from '@multizap/shared';
import { AppError } from '../../lib/errors';
import { parse } from '../../lib/validate';
import { audit } from '../audit/service';

const idParams = z.object({ id: z.string().uuid('Identificador inválido.') });

const STATUS: Record<string, number> = {
  NOT_FOUND: 404,
  NOT_APPROVED: 409,
  NOT_APPROVABLE: 422,
  MAX_SELECTED: 409,
  NOT_CANCELABLE: 409,
  NOT_SCHEDULABLE: 409,
  NOT_RETRYABLE: 409,
  NOT_MANUAL: 409,
  NOTHING_TO_SCHEDULE: 409,
};
function wrap<T>(p: Promise<T>): Promise<T> {
  return p.catch((e: unknown) => {
    if (e instanceof RadarError)
      throw new AppError(STATUS[e.code] ?? 422, `RADAR_${e.code}`, e.message);
    throw e;
  });
}

/** Código do convite de um link de canal (https://whatsapp.com/channel/XXXX) ou o próprio código. */
export const channelCode = (v: string) =>
  v
    .trim()
    .replace(/^.*whatsapp\.com\/channel\//i, '')
    .replace(/[/?#].*$/, '');

export async function radarRoutes(app: FastifyInstance) {
  const { prisma } = app;
  const auth = { preHandler: app.requireAuth };
  const actor = (req: FastifyRequest) => req.auth!.user;
  const discovery = new DiscoveryEngine(prisma);
  const intel = new DealIntelligenceEngine(prisma);
  const affiliate = new AffiliateEngine(prisma);
  // A fila só é reservada e enviada pelo worker; aqui apenas se cria e se edita.
  const publishing = new PublishingEngine({ prisma });
  const note = (req: FastifyRequest, action: string, id: string, details?: object) =>
    audit(prisma, req, {
      action,
      actorId: actor(req).id,
      entityType: 'radar',
      entityId: id,
      ...(details && { details: details as Prisma.InputJsonValue }),
    });
  const gateway = async (cmd: Parameters<NonNullable<typeof app.gateway>['send']>[0]) => {
    if (!app.gateway || !(await app.gateway.isAlive()))
      throw new AppError(
        503,
        'GATEWAY_UNAVAILABLE',
        'O gateway do WhatsApp não está respondendo agora.',
      );
    await app.gateway.send(cmd);
  };

  // ─── Painel, configurações, fontes ─────────────────────────────────────

  app.get('/radar/dashboard', auth, async () => dashboard(prisma));
  app.get('/radar/sources', auth, async () => ({ items: listSources() }));
  app.get('/radar/settings', auth, async () => ({ settings: await getSettings(prisma) }));
  app.patch('/radar/settings', auth, async (req) => {
    const patch = parse(radarSettingsUpdate, req.body);
    const settings = await updateSettings(prisma, patch);
    await note(req, 'radar.settings', 'default', { fields: Object.keys(patch) });
    await logEvent(prisma, {
      kind: 'settings.changed',
      message: `Configurações alteradas: ${Object.keys(patch).join(', ')}.`,
      details: patch as Record<string, unknown>,
    });
    return { settings };
  });

  // ─── Nichos ────────────────────────────────────────────────────────────

  app.get('/radar/niches', auth, async () => {
    const [niches, offers, destinations] = await Promise.all([
      prisma.radarNiche.findMany({ orderBy: { createdAt: 'asc' } }),
      prisma.radarOffer.groupBy({ by: ['nicheId', 'status'], _count: { _all: true } }),
      prisma.radarDestination.groupBy({ by: ['nicheId', 'kind'], _count: { _all: true } }),
    ]);
    return {
      items: niches.map((n) => ({
        ...n,
        minDiscountPct: Number(n.minDiscountPct),
        offers: Object.fromEntries(
          offers.filter((o) => o.nicheId === n.id).map((o) => [o.status, o._count._all]),
        ),
        destinations: Object.fromEntries(
          destinations.filter((d) => d.nicheId === n.id).map((d) => [d.kind, d._count._all]),
        ),
      })),
    };
  });

  app.post('/radar/niches', auth, async (req, reply) => {
    const input = parse(radarNicheInput, req.body);
    let slug = slugify(input.name) || 'nicho';
    if (await prisma.radarNiche.findUnique({ where: { slug } }))
      slug = `${slug}-${Date.now().toString(36)}`;
    const niche = await prisma.radarNiche.create({
      data: { ...input, slug, messageTemplate: input.messageTemplate || null },
    });
    await note(req, 'radar.niche_created', niche.id);
    return reply
      .code(201)
      .send({ niche: { ...niche, minDiscountPct: Number(niche.minDiscountPct) } });
  });

  app.patch('/radar/niches/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const patch = parse(radarNicheUpdate, req.body);
    if (!(await prisma.radarNiche.findUnique({ where: { id } })))
      throw new AppError(404, 'RADAR_NOT_FOUND', 'Nicho não encontrado.');
    const niche = await prisma.radarNiche.update({
      where: { id },
      data: {
        ...patch,
        ...(patch.messageTemplate !== undefined && {
          messageTemplate: patch.messageTemplate || null,
        }),
      },
    });
    await note(req, 'radar.niche_updated', id, { fields: Object.keys(patch) });
    return { niche: { ...niche, minDiscountPct: Number(niche.minDiscountPct) } };
  });

  app.post('/radar/niches/:id/pause', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const { paused } = parse(z.object({ paused: z.boolean() }), req.body);
    const niche = await prisma.radarNiche.update({ where: { id }, data: { paused } }).catch(() => {
      throw new AppError(404, 'RADAR_NOT_FOUND', 'Nicho não encontrado.');
    });
    await logEvent(prisma, {
      kind: paused ? 'niche.paused' : 'niche.resumed',
      message: `Nicho "${niche.name}" ${paused ? 'pausado' : 'retomado'}.`,
      nicheId: id,
    });
    await note(req, 'radar.niche_pause', id, { paused });
    return { ok: true };
  });

  app.delete('/radar/niches/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    if (await prisma.radarPost.count({ where: { offer: { nicheId: id }, status: 'SENT' } }))
      throw new AppError(
        409,
        'RADAR_HAS_HISTORY',
        'Este nicho já tem publicações. Desative-o em vez de excluir.',
      );
    await prisma.radarNiche.delete({ where: { id } }).catch(() => {
      throw new AppError(404, 'RADAR_NOT_FOUND', 'Nicho não encontrado.');
    });
    await note(req, 'radar.niche_deleted', id);
    return { ok: true };
  });

  // ─── Destinos (grupos e canais) ────────────────────────────────────────

  app.get('/radar/destinations', auth, async (req) => {
    const { nicheId } = parse(z.object({ nicheId: z.string().uuid().optional() }), req.query);
    const rows = await prisma.radarDestination.findMany({
      where: nicheId ? { nicheId } : {},
      orderBy: { createdAt: 'asc' },
      include: {
        account: { select: { name: true, status: true } },
        niche: { select: { name: true, color: true } },
      },
    });
    return {
      items: rows.map((d) => ({
        id: d.id,
        nicheId: d.nicheId,
        nicheName: d.niche.name,
        nicheColor: d.niche.color,
        kind: d.kind,
        accountId: d.accountId,
        accountName: d.account.name,
        accountConnected: d.account.status === 'CONNECTED',
        name: d.name,
        jid: d.jid,
        resolved: !!d.jid,
        enabled: d.enabled,
        paused: d.paused,
        verified: !!d.verifiedAt,
        lastError: d.lastError,
        minIntervalMinutes: d.minIntervalMinutes,
        maxPerHour: d.maxPerHour,
        maxPerDay: d.maxPerDay,
      })),
    };
  });

  app.post('/radar/destinations', auth, async (req, reply) => {
    const input = parse(radarDestinationInput, req.body);
    const [niche, account] = await Promise.all([
      prisma.radarNiche.findUnique({ where: { id: input.nicheId } }),
      prisma.account.findUnique({ where: { id: input.accountId } }),
    ]);
    if (!niche) throw new AppError(404, 'RADAR_NOT_FOUND', 'Nicho não encontrado.');
    if (!account) throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'Instância não encontrada.');
    const jid = input.jid || null;
    if (
      jid &&
      (await prisma.radarDestination.findFirst({ where: { accountId: input.accountId, jid } }))
    )
      throw new AppError(
        409,
        'RADAR_DUPLICATE',
        'Este destino já está cadastrado nesta instância.',
      );
    const dest = await prisma.radarDestination.create({
      data: {
        nicheId: input.nicheId,
        kind: input.kind,
        accountId: input.accountId,
        name: input.name,
        jid,
        inviteCode: input.kind === 'CHANNEL' && input.invite ? channelCode(input.invite) : null,
        minIntervalMinutes: input.minIntervalMinutes ?? null,
        maxPerHour: input.maxPerHour ?? null,
        maxPerDay: input.maxPerDay ?? null,
      },
    });
    if (dest.kind === 'CHANNEL' && !dest.jid && dest.inviteCode)
      await gateway({
        type: 'radar-resolve-channel',
        accountId: dest.accountId,
        destinationId: dest.id,
      }).catch(() => undefined);
    await note(req, 'radar.destination_created', dest.id, { kind: dest.kind });
    return reply.code(201).send({ id: dest.id });
  });

  app.patch('/radar/destinations/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const patch = parse(radarDestinationUpdate, req.body);
    const d = await prisma.radarDestination.update({ where: { id }, data: patch }).catch(() => {
      throw new AppError(404, 'RADAR_NOT_FOUND', 'Destino não encontrado.');
    });
    if (patch.paused !== undefined || patch.enabled !== undefined)
      await logEvent(prisma, {
        kind: 'destination.changed',
        message: `Destino "${d.name}": ${patch.enabled === false ? 'desativado' : patch.paused ? 'pausado' : 'ativo'}.`,
        nicheId: d.nicheId,
        details: { destinationId: id, ...patch },
      });
    await note(req, 'radar.destination_updated', id, { fields: Object.keys(patch) });
    return { ok: true };
  });

  app.post('/radar/destinations/:id/resolve', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const d = await prisma.radarDestination.findUnique({ where: { id } });
    if (!d || d.kind !== 'CHANNEL' || !d.inviteCode)
      throw new AppError(
        422,
        'RADAR_NOT_RESOLVABLE',
        'Só canais com convite podem ser consultados.',
      );
    await gateway({ type: 'radar-resolve-channel', accountId: d.accountId, destinationId: id });
    return { ok: true };
  });

  app.delete('/radar/destinations/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    if (await prisma.radarPost.count({ where: { destinationId: id, status: 'SENT' } }))
      throw new AppError(
        409,
        'RADAR_HAS_HISTORY',
        'Este destino já recebeu publicações. Desative-o em vez de excluir.',
      );
    await prisma.radarDestination.delete({ where: { id } }).catch(() => {
      throw new AppError(404, 'RADAR_NOT_FOUND', 'Destino não encontrado.');
    });
    await note(req, 'radar.destination_deleted', id);
    return { ok: true };
  });

  app.get('/radar/groups', auth, async (req) => {
    const { accountId } = parse(z.object({ accountId: z.string().uuid() }), req.query);
    const groups = await prisma.radarKnownGroup.findMany({
      where: { accountId },
      orderBy: { name: 'asc' },
    });
    const used = new Set(
      (await prisma.radarDestination.findMany({ where: { accountId }, select: { jid: true } })).map(
        (x) => x.jid,
      ),
    );
    return {
      items: groups.map((g) => ({
        jid: g.jid,
        name: g.name,
        participants: g.participants,
        syncedAt: g.syncedAt.toISOString(),
        used: used.has(g.jid),
      })),
    };
  });

  app.post('/radar/groups/sync', auth, async (req, reply) => {
    const { accountId } = parse(z.object({ accountId: z.string().uuid() }), req.body);
    if (!(await prisma.account.findUnique({ where: { id: accountId } })))
      throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'Instância não encontrada.');
    await gateway({ type: 'radar-sync-groups', accountId });
    return reply.code(202).send({ ok: true });
  });

  // ─── Produtos e links de afiliado ──────────────────────────────────────

  const offerSelect = {
    include: {
      product: {
        include: { links: { where: { active: true }, orderBy: { createdAt: 'desc' as const } } },
      },
      niche: { select: { name: true, color: true } },
      posts: { include: { destination: { select: { id: true, name: true, kind: true } } } },
    },
  };
  type OfferRow = Prisma.RadarOfferGetPayload<typeof offerSelect>;
  const offerDTO = (o: OfferRow) => ({
    id: o.id,
    nicheId: o.nicheId,
    nicheName: o.niche.name,
    nicheColor: o.niche.color,
    status: o.status,
    discountPct: o.discountPct === null ? null : Number(o.discountPct),
    priceCents: o.priceCents,
    previousPriceCents: o.previousPriceCents,
    reasons: (o.validation as { reasons?: { code: string; message: string }[] }).reasons ?? [],
    messageOverride: o.messageOverride,
    createdAt: o.createdAt.toISOString(),
    product: {
      id: o.product.id,
      title: o.product.title,
      imageUrl: o.product.imageUrl,
      url: o.product.url,
      category: o.product.category,
      sellerName: o.product.sellerName,
      condition: o.product.condition,
      source: o.product.source,
      fetchedAt: o.product.fetchedAt.toISOString(),
      affiliateUrl: o.product.links[0]?.url ?? null,
    },
    posts: o.posts.map((p) => ({
      id: p.id,
      destinationId: p.destinationId,
      destinationName: p.destination.name,
      kind: p.destination.kind,
      status: p.status,
      scheduledFor: p.scheduledFor.toISOString(),
      sentAt: p.sentAt?.toISOString() ?? null,
      attempts: p.attempts,
      error: p.error,
      waitingReason: p.waitingReason,
      messageText: p.messageText,
    })),
  });

  app.post('/radar/products', auth, async (req, reply) => {
    const input = parse(radarProductInput, req.body);
    const { product, offer } = await wrap(discovery.addManual(input));
    await note(req, 'radar.product_added', product.id);
    const full = await prisma.radarOffer.findUniqueOrThrow({
      where: { id: offer.id },
      ...offerSelect,
    });
    return reply.code(201).send({ offer: offerDTO(full) });
  });

  app.post('/radar/products/import', auth, async (req, reply) => {
    const { items } = parse(radarProductImport, req.body);
    const results: { index: number; ok: boolean; status?: string; error?: string }[] = [];
    for (const [index, it] of items.entries()) {
      try {
        const { offer } = await discovery.addManual(it);
        results.push({ index, ok: true, status: offer.status });
      } catch (e) {
        results.push({ index, ok: false, error: e instanceof Error ? e.message : 'Erro.' });
      }
    }
    await note(req, 'radar.product_import', 'bulk', {
      total: items.length,
      ok: results.filter((r) => r.ok).length,
    });
    return reply.code(201).send({ results });
  });

  app.post('/radar/products/:id/price', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const body = parse(
      z.object({
        priceCents: z.number().int().min(1),
        previousPriceCents: z.number().int().min(1).nullish(),
      }),
      req.body,
    );
    const r = await wrap(discovery.confirmPrice(id, body)).catch((e: unknown) => {
      if ((e as { code?: string }).code === 'P2025')
        throw new AppError(404, 'RADAR_NOT_FOUND', 'Produto não encontrado.');
      throw e;
    });
    await note(req, 'radar.price_confirmed', id);
    const full = await prisma.radarOffer.findUniqueOrThrow({
      where: { id: r.offerId },
      ...offerSelect,
    });
    return { offer: offerDTO(full) };
  });

  app.post('/radar/products/:id/links', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const { url, label } = parse(
      z.object({ url: z.string().trim().max(2000), label: z.string().trim().max(80).nullish() }),
      req.body,
    );
    await wrap(affiliate.attach(id, url, label));
    const offer = await intel.upsertOffer(id);
    await note(req, 'radar.link_attached', id);
    const full = await prisma.radarOffer.findUniqueOrThrow({
      where: { id: offer.id },
      ...offerSelect,
    });
    return { offer: offerDTO(full) };
  });

  // ─── Ofertas ───────────────────────────────────────────────────────────

  const offersQuery = z.object({
    nicheId: z.string().uuid().optional(),
    status: z
      .enum(['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'BLOCKED', 'NEEDS_LINK', 'EXPIRED'])
      .optional(),
    category: z.string().trim().max(120).optional(),
    minDiscount: z.coerce.number().min(0).max(100).optional(),
    minPrice: z.coerce.number().int().min(0).optional(),
    maxPrice: z.coerce.number().int().min(0).optional(),
    q: z.string().trim().max(120).optional(),
    page: z.coerce.number().int().min(1).default(1),
  });
  const PAGE = 24;

  app.get('/radar/offers', auth, async (req) => {
    const q = parse(offersQuery, req.query);
    const where: Prisma.RadarOfferWhereInput = {
      ...(q.nicheId && { nicheId: q.nicheId }),
      ...(q.status && { status: q.status }),
      ...(q.minDiscount !== undefined && { discountPct: { gte: q.minDiscount } }),
      ...((q.minPrice !== undefined || q.maxPrice !== undefined) && {
        priceCents: {
          ...(q.minPrice !== undefined && { gte: q.minPrice }),
          ...(q.maxPrice !== undefined && { lte: q.maxPrice }),
        },
      }),
      ...((q.category || q.q) && {
        product: {
          ...(q.category && { category: { equals: q.category, mode: 'insensitive' as const } }),
          ...(q.q && { title: { contains: q.q, mode: 'insensitive' as const } }),
        },
      }),
    };
    const [total, rows] = await Promise.all([
      prisma.radarOffer.count({ where }),
      prisma.radarOffer.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * PAGE,
        take: PAGE,
        ...offerSelect,
      }),
    ]);
    return { total, pageSize: PAGE, items: rows.map(offerDTO) };
  });

  const loadOffer = async (id: string) => {
    const o = await prisma.radarOffer.findUnique({ where: { id }, ...offerSelect });
    if (!o) throw new AppError(404, 'RADAR_NOT_FOUND', 'Oferta não encontrada.');
    return o;
  };

  app.get('/radar/offers/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const o = await loadOffer(id);
    const events = await history(prisma, { offerId: id, limit: 100 });
    return {
      offer: offerDTO(o),
      validation: o.validation,
      events: events.map((e) => ({
        id: e.id,
        kind: e.kind,
        message: e.message,
        createdAt: e.createdAt.toISOString(),
      })),
    };
  });

  for (const decision of ['approve', 'reject'] as const)
    app.post(`/radar/offers/:id/${decision}`, auth, async (req) => {
      const { id } = parse(idParams, req.params);
      await loadOffer(id);
      await wrap(intel.decide(id, decision));
      await note(req, `radar.offer_${decision}`, id);
      return { offer: offerDTO(await loadOffer(id)) };
    });

  app.patch('/radar/offers/:id/message', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const { text } = parse(z.object({ text: z.string().trim().max(1500).nullable() }), req.body);
    await loadOffer(id);
    await wrap(publishing.editMessage(id, text || null));
    await note(req, 'radar.offer_message', id);
    return { offer: offerDTO(await loadOffer(id)) };
  });

  app.post('/radar/offers/:id/enqueue', auth, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const body = parse(
      z.object({
        destinationIds: z.array(z.string().uuid()).min(1).max(50).optional(),
        scheduledFor: z.coerce.date().optional(),
      }),
      req.body ?? {},
    );
    await loadOffer(id);
    const r = await wrap(
      publishing.enqueue(id, body.destinationIds, { scheduledFor: body.scheduledFor }),
    );
    await note(req, 'radar.offer_enqueued', id, { created: r.created.length });
    return reply.code(201).send({ ...r, offer: offerDTO(await loadOffer(id)) });
  });

  app.post('/radar/schedule', auth, async (req) => {
    const body = parse(
      z.object({
        offerIds: z.array(z.string().uuid()).min(1).max(200).optional(),
        destinationIds: z.array(z.string().uuid()).min(1).max(50).optional(),
        dryRun: z.boolean().default(false),
      }),
      req.body ?? {},
    );
    const r = await wrap(scheduleAll(prisma, publishing, body));
    if (!body.dryRun) await note(req, 'radar.schedule_all', 'bulk', { scheduled: r.scheduled });
    return r;
  });

  // ─── Banco de ofertas (produtos guardados, para republicar) ───────────

  app.get('/radar/bank', auth, async (req) => {
    const q = parse(
      z.object({
        nicheId: z.string().uuid().optional(),
        q: z.string().trim().max(120).optional(),
        sort: z.enum(['recent', 'oldest', 'most', 'never']).default('recent'),
        page: z.coerce.number().int().min(1).default(1),
      }),
      req.query,
    );
    const where: Prisma.RadarProductWhereInput = {
      ...(q.nicheId && { nicheId: q.nicheId }),
      ...(q.q && { title: { contains: q.q, mode: 'insensitive' as const } }),
      ...(q.sort === 'never' && { offers: { none: { posts: { some: { status: 'SENT' } } } } }),
    };
    const BANK_PAGE = 24;
    const rows = await prisma.radarProduct.findMany({
      where,
      include: {
        niche: { select: { name: true, color: true } },
        links: { where: { active: true }, orderBy: { createdAt: 'desc' }, take: 1 },
        offers: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            status: true,
            validation: true,
            posts: {
              where: { status: 'SENT' },
              select: { sentAt: true, destination: { select: { name: true, kind: true } } },
            },
          },
        },
      },
    });
    const items = rows.map((p) => {
      const sent = p.offers.flatMap((o) => o.posts).filter((x) => x.sentAt);
      const times = sent.map((x) => x.sentAt!.getTime());
      const current = p.offers[0];
      return {
        id: p.id,
        nicheId: p.nicheId,
        nicheName: p.niche.name,
        nicheColor: p.niche.color,
        title: p.title,
        imageUrl: p.imageUrl,
        url: p.url,
        category: p.category,
        priceCents: p.priceCents,
        previousPriceCents: p.previousPriceCents,
        priceCheckedAt: p.fetchedAt.toISOString(),
        affiliateUrl: p.links[0]?.url ?? null,
        publishedCount: new Set(p.offers.filter((o) => o.posts.length).map((o) => o.id)).size,
        lastPublishedAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
        lastDestinations: [...new Set(sent.map((x) => x.destination.name))].slice(0, 3),
        currentOffer: current
          ? {
              id: current.id,
              status: current.status,
              reasons:
                (current.validation as { reasons?: { code: string; message: string }[] }).reasons ??
                [],
            }
          : null,
      };
    });
    const last = (x: { lastPublishedAt: string | null }) =>
      x.lastPublishedAt ? Date.parse(x.lastPublishedAt) : 0;
    items.sort((a, b) =>
      q.sort === 'oldest'
        ? (last(a) || Infinity) - (last(b) || Infinity)
        : q.sort === 'most'
          ? b.publishedCount - a.publishedCount
          : last(b) - last(a),
    );
    return {
      total: items.length,
      pageSize: BANK_PAGE,
      items: items.slice((q.page - 1) * BANK_PAGE, q.page * BANK_PAGE),
    };
  });

  app.post('/radar/bank/republish', auth, async (req) => {
    const body = parse(
      z.object({
        approve: z.boolean().default(true),
        items: z
          .array(
            z.object({
              productId: z.string().uuid(),
              /** Só é aceito com preço reconfirmado por você. */
              priceCents: z.number().int().min(1),
              previousPriceCents: z.number().int().min(1).nullish(),
              affiliateUrl: z.string().trim().max(2000).nullish(),
            }),
          )
          .min(1)
          .max(100),
      }),
      req.body,
    );
    const results: {
      productId: string;
      ok: boolean;
      status?: string;
      reason?: string;
      error?: string;
    }[] = [];
    for (const it of body.items) {
      try {
        if (it.affiliateUrl) await wrap(affiliate.attach(it.productId, it.affiliateUrl));
        const r = await wrap(
          discovery.confirmPrice(it.productId, {
            priceCents: it.priceCents,
            previousPriceCents: it.previousPriceCents,
          }),
        );
        let offer = await prisma.radarOffer.findUniqueOrThrow({ where: { id: r.offerId } });
        if (body.approve && offer.status === 'PENDING_REVIEW') {
          try {
            await intel.decide(offer.id, 'approve');
            offer = await prisma.radarOffer.findUniqueOrThrow({ where: { id: offer.id } });
          } catch {
            /* continua pendente de aprovação manual */
          }
        }
        const reasons = (offer.validation as { reasons?: { message: string }[] }).reasons ?? [];
        results.push({
          productId: it.productId,
          ok: true,
          status: offer.status,
          reason: reasons[0]?.message,
        });
      } catch (e) {
        results.push({
          productId: it.productId,
          ok: false,
          error: e instanceof Error ? e.message : 'Erro.',
        });
      }
    }
    await note(req, 'radar.bank_republish', 'bulk', {
      total: body.items.length,
      ok: results.filter((r) => r.ok).length,
    });
    return { results };
  });

  // ─── Fila ──────────────────────────────────────────────────────────────

  app.get('/radar/posts', auth, async (req) => {
    const q = parse(
      z.object({
        status: z.enum(['QUEUED', 'SENDING', 'SENT', 'FAILED', 'CANCELED', 'MANUAL']).optional(),
        nicheId: z.string().uuid().optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      }),
      req.query,
    );
    const rows = await prisma.radarPost.findMany({
      where: {
        ...(q.status && { status: q.status }),
        ...(q.nicheId && { offer: { nicheId: q.nicheId } }),
      },
      orderBy: [{ scheduledFor: 'desc' }],
      take: q.limit,
      include: {
        destination: { select: { name: true, kind: true } },
        offer: {
          select: {
            id: true,
            product: { select: { title: true, imageUrl: true } },
            niche: { select: { name: true, color: true } },
          },
        },
      },
    });
    return {
      items: rows.map((p) => ({
        id: p.id,
        offerId: p.offerId,
        status: p.status,
        destination: p.destination.name,
        kind: p.destination.kind,
        product: p.offer.product.title,
        imageUrl: p.offer.product.imageUrl,
        niche: p.offer.niche.name,
        nicheColor: p.offer.niche.color,
        scheduledFor: p.scheduledFor.toISOString(),
        sentAt: p.sentAt?.toISOString() ?? null,
        attempts: p.attempts,
        error: p.error,
        waitingReason: p.waitingReason,
        messageText: p.status === 'MANUAL' ? p.messageText : undefined,
      })),
    };
  });

  const postAction = (name: string, run: (id: string, body: unknown) => Promise<unknown>) =>
    app.post(`/radar/posts/:id/${name}`, auth, async (req) => {
      const { id } = parse(idParams, req.params);
      await wrap(run(id, req.body));
      await note(req, `radar.post_${name}`, id);
      return { ok: true };
    });
  postAction('cancel', (id) => publishing.cancel(id));
  postAction('retry', (id) => publishing.retry(id));
  postAction('manual', (id) => publishing.prepareManual(id));
  postAction('confirm-manual', (id) => publishing.confirmManual(id));
  postAction('schedule', (id, body) =>
    publishing.schedule(id, parse(z.object({ at: z.coerce.date() }), body).at),
  );

  // ─── Histórico ─────────────────────────────────────────────────────────

  app.get('/radar/history', auth, async (req) => {
    const q = parse(
      z.object({
        nicheId: z.string().uuid().optional(),
        kind: z.string().max(40).optional(),
        offerId: z.string().uuid().optional(),
        before: z.coerce.date().optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      }),
      req.query,
    );
    const rows = await history(prisma, q);
    return {
      items: rows.map((e) => ({
        id: e.id,
        kind: e.kind,
        message: e.message,
        nicheId: e.nicheId,
        offerId: e.offerId,
        postId: e.postId,
        details: e.details,
        createdAt: e.createdAt.toISOString(),
      })),
    };
  });
}
