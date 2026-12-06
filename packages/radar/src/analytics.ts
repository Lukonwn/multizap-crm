import type { PrismaClient } from '@multizap/database';
import { localParts } from './limits';
import { getSettings } from './settings';

const HOUR = 3_600_000;

/** AnalyticsEngine: números reais calculados do banco. Nada de estimativa ou dado fictício. */
export async function dashboard(prisma: PrismaClient, now = new Date()) {
  const settings = await getSettings(prisma);
  const [products, offers, posts, destinations, upcoming, sentRows, niches] = await Promise.all([
    prisma.radarProduct.count(),
    prisma.radarOffer.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.radarPost.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.radarDestination.findMany({ select: { kind: true, enabled: true, paused: true } }),
    prisma.radarPost.findMany({
      where: { status: { in: ['QUEUED', 'MANUAL'] } },
      orderBy: { scheduledFor: 'asc' },
      take: 10,
      include: {
        destination: { select: { name: true, kind: true } },
        offer: {
          select: {
            product: { select: { title: true } },
            niche: { select: { name: true, color: true } },
          },
        },
      },
    }),
    prisma.radarPost.findMany({
      where: {
        status: { in: ['SENDING', 'SENT'] },
        sendStartedAt: { gt: new Date(now.getTime() - 15 * 86_400_000) },
      },
      select: {
        offerId: true,
        sendStartedAt: true,
        status: true,
        offer: { select: { nicheId: true } },
      },
    }),
    prisma.radarNiche.findMany({ select: { id: true, name: true, color: true } }),
  ]);
  const by = <T extends string>(rows: { status: T; _count: { _all: number } }[]) =>
    Object.fromEntries(rows.map((r) => [r.status, r._count._all])) as Partial<Record<T, number>>;
  const o = by(offers);
  const p = by(posts);

  const today = localParts(now, settings.timezone).dayKey;
  const distinct = (rows: typeof sentRows) => new Set(rows.map((r) => r.offerId)).size;
  const todayRows = sentRows.filter(
    (r) => localParts(r.sendStartedAt!, settings.timezone).dayKey === today,
  );
  const hourRows = sentRows.filter((r) => r.sendStartedAt!.getTime() > now.getTime() - HOUR);

  // Série dos últimos 14 dias (publicações concluídas por dia, no fuso configurado).
  const series: { day: string; count: number }[] = [];
  for (let i = 13; i >= 0; i--) {
    const day = localParts(new Date(now.getTime() - i * 86_400_000), settings.timezone).dayKey;
    series.push({
      day,
      count: sentRows.filter(
        (r) =>
          r.status === 'SENT' && localParts(r.sendStartedAt!, settings.timezone).dayKey === day,
      ).length,
    });
  }
  const live = destinations.filter((d) => d.enabled && !d.paused);
  return {
    paused: settings.paused,
    totals: {
      products,
      offersFound: Object.values(o).reduce((a, b) => a + (b ?? 0), 0),
      approved: o.APPROVED ?? 0,
      pendingReview: o.PENDING_REVIEW ?? 0,
      discarded: (o.REJECTED ?? 0) + (o.BLOCKED ?? 0) + (o.EXPIRED ?? 0),
      needsLink: o.NEEDS_LINK ?? 0,
      published: p.SENT ?? 0,
      pending: (p.QUEUED ?? 0) + (p.SENDING ?? 0) + (p.MANUAL ?? 0),
      failed: p.FAILED ?? 0,
      groupsActive: live.filter((d) => d.kind === 'GROUP').length,
      channelsActive: live.filter((d) => d.kind === 'CHANNEL').length,
    },
    limits: {
      dailyUsed: distinct(todayRows),
      dailyMax: settings.maxPerDay,
      lastHour: distinct(hourRows),
      hourMax: settings.maxPerHour,
      minIntervalMinutes: settings.minIntervalMinutes,
    },
    offerStatus: o,
    postStatus: p,
    series,
    perNiche: niches.map((n) => ({
      id: n.id,
      name: n.name,
      color: n.color,
      published: new Set(
        sentRows
          .filter((r) => r.status === 'SENT' && r.offer.nicheId === n.id)
          .map((r) => r.offerId),
      ).size,
    })),
    upcoming: upcoming.map((x) => ({
      id: x.id,
      status: x.status,
      scheduledFor: x.scheduledFor.toISOString(),
      waitingReason: x.waitingReason,
      destination: x.destination.name,
      destinationKind: x.destination.kind,
      product: x.offer.product.title,
      niche: x.offer.niche.name,
      nicheColor: x.offer.niche.color,
    })),
    /** Não há fonte oficial de cliques/vendas/comissões conectada: o painel mostra isso, sem inventar. */
    results: {
      available: false,
      note: 'Cliques, vendas e comissões não estão disponíveis: nenhuma fonte oficial de dados foi conectada.',
    },
  };
}

export async function history(
  prisma: PrismaClient,
  q: {
    nicheId?: string;
    kind?: string;
    offerId?: string;
    postId?: string;
    limit?: number;
    before?: Date;
  },
) {
  return prisma.radarEvent.findMany({
    where: {
      ...(q.nicheId && { nicheId: q.nicheId }),
      ...(q.kind && { kind: { startsWith: q.kind } }),
      ...(q.offerId && { offerId: q.offerId }),
      ...(q.postId && { postId: q.postId }),
      ...(q.before && { createdAt: { lt: q.before } }),
    },
    orderBy: { createdAt: 'desc' },
    take: Math.min(q.limit ?? 50, 200),
  });
}
