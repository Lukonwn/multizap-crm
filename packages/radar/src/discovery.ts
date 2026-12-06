import { createHash } from 'node:crypto';
import type { PrismaClient, RadarProduct } from '@multizap/database';
import { AffiliateEngine, RadarError } from './affiliate';
import { logEvent } from './events';
import { DealIntelligenceEngine } from './intelligence';

/** Produto como vem de uma fonte (ainda sem vínculo com nicho). */
export interface SourceProduct {
  externalId: string;
  title: string;
  url: string;
  imageUrl?: string | null;
  priceCents: number | null;
  previousPriceCents?: number | null;
  category?: string | null;
  sellerName?: string | null;
  condition?: string | null;
}

/**
 * Contrato de uma fonte de produtos. O Mercado Livre será uma implementação deste contrato (ainda não existe:
 * depende da documentação e das credenciais da API). Fontes futuras seguem o mesmo contrato.
 */
export interface ProductSource {
  readonly id: string;
  /** Pronta para uso? Se não, `reason` diz o que falta (aparece no painel). */
  status(): { ready: boolean; reason?: string };
  search?(query: {
    keywords: string[];
    category?: string;
    limit: number;
  }): Promise<SourceProduct[]>;
  refresh?(externalId: string): Promise<SourceProduct | null>;
}

const sources = new Map<string, ProductSource>();
export const registerSource = (s: ProductSource) => void sources.set(s.id, s);
export const listSources = () => [...sources.values()].map((s) => ({ id: s.id, ...s.status() }));

/** Fonte "manual": produtos cadastrados ou importados por você. Não busca nada sozinha. */
registerSource({
  id: 'manual',
  status: () => ({ ready: true }),
});
/** Placeholder explícito: aparece no painel como não configurada, sem fingir que funciona. */
registerSource({
  id: 'mercadolivre',
  status: () => ({
    ready: false,
    reason:
      'Conector do Mercado Livre ainda não implementado (aguardando documentação oficial e credenciais).',
  }),
});

const externalIdFor = (url: string) => {
  const u = new URL(url);
  return createHash('sha1')
    .update(`${u.hostname}${u.pathname}`.toLowerCase())
    .digest('hex')
    .slice(0, 24);
};

export interface ManualProductInput {
  nicheId: string;
  title: string;
  url: string;
  imageUrl?: string | null;
  priceCents: number;
  previousPriceCents?: number | null;
  category?: string | null;
  sellerName?: string | null;
  condition?: string | null;
  affiliateUrl?: string | null;
}

/** DiscoveryEngine: entrada de produtos (por enquanto, cadastro/importação manual) e atualização de preço. */
export class DiscoveryEngine {
  private readonly intelligence: DealIntelligenceEngine;
  private readonly affiliate: AffiliateEngine;
  constructor(
    private readonly prisma: PrismaClient,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.intelligence = new DealIntelligenceEngine(prisma, now);
    this.affiliate = new AffiliateEngine(prisma);
  }

  /** Cria ou atualiza o produto (mesmo link no mesmo nicho = mesmo produto) e reavalia a oferta. */
  async addManual(input: ManualProductInput) {
    const niche = await this.prisma.radarNiche.findUnique({ where: { id: input.nicheId } });
    if (!niche) throw new RadarError('NOT_FOUND', 'Nicho não encontrado.');
    const externalId = externalIdFor(input.url);
    const data = {
      title: input.title.trim(),
      url: input.url.trim(),
      imageUrl: input.imageUrl ?? null,
      priceCents: input.priceCents,
      previousPriceCents: input.previousPriceCents ?? null,
      category: input.category ?? null,
      sellerName: input.sellerName ?? null,
      condition: input.condition ?? null,
      fetchedAt: this.now(),
    };
    const product = await this.prisma.radarProduct.upsert({
      where: { nicheId_source_externalId: { nicheId: niche.id, source: 'manual', externalId } },
      update: data,
      create: { ...data, nicheId: niche.id, source: 'manual', externalId },
    });
    await logEvent(this.prisma, {
      kind: 'product.found',
      message: `Produto registrado: ${product.title.slice(0, 80)}`,
      nicheId: niche.id,
      productId: product.id,
      details: {
        source: 'manual',
        priceCents: data.priceCents,
        previousPriceCents: data.previousPriceCents,
      },
    });
    if (input.affiliateUrl) await this.affiliate.attach(product.id, input.affiliateUrl);
    const offer = await this.intelligence.upsertOffer(product.id);
    return { product, offer };
  }

  /** Confirma/atualiza o preço de um produto manual (zera a "idade" dos dados) e reavalia. */
  async confirmPrice(
    productId: string,
    input: { priceCents: number; previousPriceCents?: number | null },
  ): Promise<{ product: RadarProduct; offerId: string }> {
    const product = await this.prisma.radarProduct.update({
      where: { id: productId },
      data: {
        priceCents: input.priceCents,
        previousPriceCents: input.previousPriceCents ?? null,
        fetchedAt: this.now(),
      },
    });
    await logEvent(this.prisma, {
      kind: 'product.refreshed',
      message: 'Preço confirmado de novo.',
      nicheId: product.nicheId,
      productId,
      details: {
        priceCents: input.priceCents,
        previousPriceCents: input.previousPriceCents ?? null,
      },
    });
    const offer = await this.intelligence.upsertOffer(productId);
    return { product, offerId: offer.id };
  }
}
