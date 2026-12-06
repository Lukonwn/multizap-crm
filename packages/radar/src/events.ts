import type { Prisma, PrismaClient } from '@multizap/database';

export type RadarDb = PrismaClient | Prisma.TransactionClient;

/** Histórico/log do Radar: tudo que acontece com produto, oferta e publicação fica aqui. */
export async function logEvent(
  db: RadarDb,
  e: {
    kind: string;
    message: string;
    nicheId?: string | null;
    productId?: string | null;
    offerId?: string | null;
    postId?: string | null;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  await db.radarEvent
    .create({
      data: {
        kind: e.kind,
        message: e.message.slice(0, 500),
        nicheId: e.nicheId ?? null,
        productId: e.productId ?? null,
        offerId: e.offerId ?? null,
        postId: e.postId ?? null,
        details: (e.details ?? {}) as Prisma.InputJsonValue,
      },
    })
    .catch(() => undefined);
}
