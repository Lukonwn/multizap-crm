import type { PrismaClient } from '@multizap/database';
import { checkAffiliateUrl } from '@multizap/shared';
import { logEvent } from './events';

export class RadarError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * AffiliateEngine: só guarda links de afiliado que VOCÊ gerou (cadastro ou importação). Não gera links,
 * não usa login nem cookies do portal de afiliados. Link comum nunca é aceito como afiliado.
 */
export class AffiliateEngine {
  constructor(private readonly prisma: PrismaClient) {}

  async attach(productId: string, url: string, label?: string | null) {
    const product = await this.prisma.radarProduct.findUnique({ where: { id: productId } });
    if (!product) throw new RadarError('NOT_FOUND', 'Produto não encontrado.');
    const problem = checkAffiliateUrl(url, product.url);
    if (problem) throw new RadarError('INVALID_LINK', problem);
    const clean = url.trim();
    const existing = await this.prisma.radarAffiliateLink.findFirst({
      where: { productId, url: clean },
    });
    if (existing) {
      if (!existing.active)
        await this.prisma.radarAffiliateLink.update({
          where: { id: existing.id },
          data: { active: true },
        });
      return existing;
    }
    const link = await this.prisma.radarAffiliateLink.create({
      data: { productId, url: clean, label: label ?? null },
    });
    await logEvent(this.prisma, {
      kind: 'link.attached',
      message: 'Link de afiliado associado ao produto.',
      nicheId: product.nicheId,
      productId,
    });
    return link;
  }

  /** O link ativo mais recente (é ele que vai na publicação). */
  activeLink(productId: string) {
    return this.prisma.radarAffiliateLink.findFirst({
      where: { productId, active: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  async deactivate(linkId: string) {
    return this.prisma.radarAffiliateLink.update({
      where: { id: linkId },
      data: { active: false },
    });
  }
}
