import type {
  Prisma,
  PrismaClient,
  RadarNiche,
  RadarOffer,
  RadarOfferStatus,
  RadarProduct,
} from '@multizap/database';
import { calcDiscountPct } from '@multizap/shared';
import { AffiliateEngine } from './affiliate';
import { logEvent } from './events';
import { getSettings } from './settings';

export interface Reason {
  code: string;
  message: string;
}
export interface Evaluation {
  status: RadarOfferStatus;
  discountPct: number | null;
  reasons: Reason[];
}

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/**
 * Regras do nicho aplicadas a um produto. Função pura: o desconto só existe com preço anterior confiável
 * e o que falta vira BLOCKED (nunca é preenchido).
 *  - BLOCKED: informação insuficiente/divergente (preço, preço anterior, dados velhos…).
 *  - REJECTED: dados completos, mas não atende às regras do nicho.
 *  - NEEDS_LINK: passou nas regras, falta o link de afiliado.
 */
export function evaluate(
  p: Pick<
    RadarProduct,
    | 'title'
    | 'url'
    | 'priceCents'
    | 'previousPriceCents'
    | 'category'
    | 'sellerName'
    | 'condition'
    | 'fetchedAt'
    | 'imageUrl'
  >,
  n: Pick<
    RadarNiche,
    | 'keywords'
    | 'excludeKeywords'
    | 'requireKeywordMatch'
    | 'categories'
    | 'allowedConditions'
    | 'blockedSellers'
    | 'minDiscountPct'
    | 'minPriceCents'
    | 'maxPriceCents'
  >,
  ctx: { hasLink: boolean; now: Date; maxDataAgeMinutes: number },
): Evaluation {
  const blocked: Reason[] = [];
  const rejected: Reason[] = [];

  try {
    const u = new URL(p.url);
    if (u.protocol !== 'https:')
      blocked.push({ code: 'url', message: 'O link do produto não é https.' });
  } catch {
    blocked.push({ code: 'url', message: 'Link do produto inválido.' });
  }
  if (!p.priceCents || p.priceCents <= 0)
    blocked.push({ code: 'no_price', message: 'Preço atual ausente.' });
  if (!p.previousPriceCents)
    blocked.push({
      code: 'no_previous',
      message: 'Sem preço anterior confiável: não dá para calcular o desconto.',
    });
  else if (p.priceCents && p.previousPriceCents <= p.priceCents)
    blocked.push({
      code: 'no_discount',
      message: 'O preço anterior não é maior que o atual: não há desconto real.',
    });
  if (!p.imageUrl) blocked.push({ code: 'no_image', message: 'Sem imagem do produto.' });
  const ageMin = (ctx.now.getTime() - p.fetchedAt.getTime()) / 60_000;
  if (ageMin > ctx.maxDataAgeMinutes)
    blocked.push({
      code: 'stale',
      message: `Preço conferido há ${Math.round(ageMin)} min (limite: ${ctx.maxDataAgeMinutes}). Confirme de novo.`,
    });

  const discountPct = calcDiscountPct(p.previousPriceCents, p.priceCents);

  if (discountPct !== null && discountPct < Number(n.minDiscountPct))
    rejected.push({
      code: 'min_discount',
      message: `Desconto de ${discountPct}% abaixo do mínimo (${Number(n.minDiscountPct)}%).`,
    });
  if (p.priceCents && n.minPriceCents != null && p.priceCents < n.minPriceCents)
    rejected.push({ code: 'min_price', message: 'Preço abaixo do mínimo do nicho.' });
  if (p.priceCents && n.maxPriceCents != null && p.priceCents > n.maxPriceCents)
    rejected.push({ code: 'max_price', message: 'Preço acima do máximo do nicho.' });

  const title = norm(p.title);
  if (
    n.requireKeywordMatch &&
    n.keywords.length &&
    !n.keywords.some((k) => title.includes(norm(k)))
  )
    rejected.push({
      code: 'keyword',
      message: 'O título não contém nenhuma palavra-chave do nicho.',
    });
  const bad = n.excludeKeywords.find((k) => title.includes(norm(k)));
  if (bad)
    rejected.push({ code: 'exclude', message: `Título contém a palavra excluída "${bad}".` });

  if (n.categories.length) {
    if (!p.category) blocked.push({ code: 'no_category', message: 'Categoria desconhecida.' });
    else if (!n.categories.some((c) => norm(c) === norm(p.category!)))
      rejected.push({ code: 'category', message: `Categoria "${p.category}" não permitida.` });
  }
  if (n.allowedConditions.length) {
    if (!p.condition)
      blocked.push({ code: 'no_condition', message: 'Condição do produto desconhecida.' });
    else if (!n.allowedConditions.some((c) => norm(c) === norm(p.condition!)))
      rejected.push({ code: 'condition', message: `Condição "${p.condition}" não permitida.` });
  }
  if (p.sellerName && n.blockedSellers.some((s) => norm(s) === norm(p.sellerName!)))
    rejected.push({ code: 'seller', message: `Vendedor "${p.sellerName}" bloqueado.` });

  if (blocked.length) return { status: 'BLOCKED', discountPct, reasons: blocked };
  if (rejected.length) return { status: 'REJECTED', discountPct, reasons: rejected };
  if (!ctx.hasLink)
    return {
      status: 'NEEDS_LINK',
      discountPct,
      reasons: [{ code: 'no_link', message: 'Falta o link de afiliado.' }],
    };
  return { status: 'PENDING_REVIEW', discountPct, reasons: [] };
}

/**
 * DealIntelligenceEngine: cria/atualiza a oferta de um produto (idempotente por produto+nicho+preço) e aplica
 * a proteção contra duplicados.
 */
export class DealIntelligenceEngine {
  private readonly affiliate: AffiliateEngine;
  constructor(
    private readonly prisma: PrismaClient,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.affiliate = new AffiliateEngine(prisma);
  }

  /** Aprovadas e ainda não publicadas (para o limite "máximo de ofertas selecionadas"). */
  async selectedCount(nicheId: string): Promise<number> {
    return this.prisma.radarOffer.count({
      where: { nicheId, status: 'APPROVED', posts: { none: { status: 'SENT' } } },
    });
  }

  async upsertOffer(productId: string): Promise<RadarOffer> {
    const product = await this.prisma.radarProduct.findUniqueOrThrow({
      where: { id: productId },
      include: { niche: true },
    });
    const niche = product.niche;
    const settings = await getSettings(this.prisma);
    const link = await this.affiliate.activeLink(productId);
    const ev = evaluate(product, niche, {
      hasLink: !!link,
      now: this.now(),
      maxDataAgeMinutes: settings.maxDataAgeMinutes,
    });
    const reasons: Reason[] = [...ev.reasons];
    let status = ev.status;

    // Repetição: já publicado há pouco no mesmo nicho, a menos que o preço tenha caído mais.
    if (status === 'PENDING_REVIEW' && settings.dedupeDays > 0 && product.priceCents) {
      const since = new Date(this.now().getTime() - settings.dedupeDays * 86_400_000);
      const last = await this.prisma.radarPost.findFirst({
        where: {
          status: 'SENT',
          sentAt: { gt: since },
          offer: { productId, nicheId: niche.id },
        },
        orderBy: { sentAt: 'desc' },
        include: { offer: { select: { priceCents: true } } },
      });
      if (last && last.offer.priceCents !== null && product.priceCents >= last.offer.priceCents) {
        status = 'REJECTED';
        reasons.push({
          code: 'duplicate',
          message: `Produto já publicado nos últimos ${settings.dedupeDays} dias sem queda de preço.`,
        });
      }
    }

    // Mesmo produto e preço já publicado antes (fora do prazo anti-repetição): nova "rodada" da oferta,
    // para poder republicar sem mexer no histórico da anterior.
    const baseKey = `${niche.id}:${product.id}:${product.priceCents ?? 0}`;
    const rounds = await this.prisma.radarOffer.findMany({
      where: {
        productId: product.id,
        OR: [{ dedupeKey: baseKey }, { dedupeKey: { startsWith: `${baseKey}:r` } }],
      },
      orderBy: { createdAt: 'desc' },
      take: 1,
      include: { posts: { where: { status: { in: ['SENT', 'SENDING'] } }, take: 1 } },
    });
    const latest = rounds[0];
    let dedupeKey = latest?.dedupeKey ?? baseKey;
    if (latest?.posts.length) {
      const n = Number(/:r(\d+)$/.exec(latest.dedupeKey)?.[1] ?? 0) + 1;
      dedupeKey = `${baseKey}:r${n}`;
    }
    const snapshot = {
      reasons,
      checkedAt: this.now().toISOString(),
      data: {
        priceCents: product.priceCents,
        previousPriceCents: product.previousPriceCents,
        category: product.category,
        sellerName: product.sellerName,
        condition: product.condition,
        fetchedAt: product.fetchedAt.toISOString(),
        minDiscountPct: Number(niche.minDiscountPct),
      },
    };
    const existing = await this.prisma.radarOffer.findUnique({ where: { dedupeKey } });
    if (existing) {
      const decided = (existing.validation as { decidedBy?: string })?.decidedBy;
      // Decisão sua (aprovar/rejeitar) não é desfeita por reavaliação automática, salvo se virar inválida.
      if (decided === 'user' && existing.status === 'REJECTED') return existing;
      if (decided === 'user' && existing.status === 'APPROVED' && status === 'PENDING_REVIEW') {
        return this.prisma.radarOffer.update({
          where: { id: existing.id },
          data: { affiliateLinkId: link?.id ?? null },
        });
      }
    }
    if (status === 'PENDING_REVIEW' && niche.autoApprove) {
      const max = niche.maxSelected;
      if (max == null || (await this.selectedCount(niche.id)) < max) status = 'APPROVED';
      else
        reasons.push({
          code: 'max_selected',
          message: 'Limite de ofertas selecionadas do nicho atingido; aguardando aprovação manual.',
        });
    }

    const data = {
      status,
      discountPct: ev.discountPct,
      priceCents: product.priceCents,
      previousPriceCents: product.previousPriceCents,
      validation: { ...snapshot, reasons } as unknown as Prisma.InputJsonValue,
      affiliateLinkId: link?.id ?? null,
    };
    // Ofertas antigas do mesmo produto (outro preço) que ainda não saíram deixam de valer.
    await this.expireSuperseded(product.id, dedupeKey);
    const offer = await this.prisma.radarOffer.upsert({
      where: { dedupeKey },
      update: data,
      create: { ...data, productId: product.id, nicheId: niche.id, dedupeKey },
    });
    if (!existing || existing.status !== offer.status)
      await logEvent(this.prisma, {
        kind: 'offer.evaluated',
        message: `Oferta ${status}${ev.discountPct !== null ? ` (${ev.discountPct}% de desconto)` : ''}.`,
        nicheId: niche.id,
        productId: product.id,
        offerId: offer.id,
        details: snapshot,
      });
    return offer;
  }

  private async expireSuperseded(productId: string, keepKey: string) {
    const old = await this.prisma.radarOffer.findMany({
      where: {
        productId,
        dedupeKey: { not: keepKey },
        status: { in: ['PENDING_REVIEW', 'APPROVED', 'NEEDS_LINK'] },
        posts: { none: { status: { in: ['SENT', 'SENDING'] } } },
      },
      select: { id: true, nicheId: true },
    });
    for (const o of old) {
      await this.prisma.$transaction([
        this.prisma.radarOffer.update({ where: { id: o.id }, data: { status: 'EXPIRED' } }),
        this.prisma.radarPost.updateMany({
          where: { offerId: o.id, status: { in: ['QUEUED', 'MANUAL'] } },
          data: { status: 'CANCELED', error: 'Preço do produto mudou.' },
        }),
      ]);
      await logEvent(this.prisma, {
        kind: 'offer.expired',
        message: 'Oferta expirada: o preço do produto mudou.',
        nicheId: o.nicheId,
        productId,
        offerId: o.id,
      });
    }
  }

  /** Aprovação/rejeição manual. Só aprova oferta realmente válida (nada de aprovar dado faltando). */
  async decide(offerId: string, decision: 'approve' | 'reject') {
    const offer = await this.prisma.radarOffer.findUniqueOrThrow({
      where: { id: offerId },
      include: { niche: true },
    });
    if (decision === 'approve') {
      if (!['PENDING_REVIEW', 'REJECTED', 'APPROVED'].includes(offer.status))
        throw new (await import('./affiliate')).RadarError(
          'NOT_APPROVABLE',
          'Esta oferta tem pendências e não pode ser aprovada.',
        );
      // Reavalia: rejeição por regra (não por você) continua valendo; só a sua rejeição pode ser desfeita.
      const reasons = ((offer.validation as { reasons?: Reason[] }).reasons ?? []).filter(
        (r) => r.code !== 'max_selected',
      );
      const decidedByUser = (offer.validation as { decidedBy?: string }).decidedBy === 'user';
      if (offer.status === 'REJECTED' && !decidedByUser)
        throw new (await import('./affiliate')).RadarError(
          'NOT_APPROVABLE',
          `Não atende às regras do nicho: ${reasons[0]?.message ?? 'veja os motivos'}`,
        );
      const max = offer.niche.maxSelected;
      if (
        offer.status !== 'APPROVED' &&
        max != null &&
        (await this.selectedCount(offer.nicheId)) >= max
      )
        throw new (await import('./affiliate')).RadarError(
          'MAX_SELECTED',
          'O nicho já atingiu o máximo de ofertas selecionadas.',
        );
    }
    const updated = await this.prisma.radarOffer.update({
      where: { id: offerId },
      data: {
        status: decision === 'approve' ? 'APPROVED' : 'REJECTED',
        validation: {
          ...(offer.validation as object),
          decidedBy: 'user',
          decidedAt: this.now().toISOString(),
        } as Prisma.InputJsonValue,
      },
    });
    if (decision === 'reject')
      await this.prisma.radarPost.updateMany({
        where: { offerId, status: { in: ['QUEUED', 'MANUAL'] } },
        data: { status: 'CANCELED', error: 'Oferta rejeitada.' },
      });
    await logEvent(this.prisma, {
      kind: decision === 'approve' ? 'offer.approved' : 'offer.rejected',
      message: decision === 'approve' ? 'Oferta aprovada por você.' : 'Oferta rejeitada por você.',
      nicheId: offer.nicheId,
      productId: offer.productId,
      offerId,
    });
    return updated;
  }
}
