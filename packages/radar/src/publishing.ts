import type {
  Prisma,
  PrismaClient,
  RadarDestination,
  RadarNiche,
  RadarOffer,
  RadarPost,
  RadarProduct,
  RadarSettings,
} from '@multizap/database';
import { RadarError } from './affiliate';
import { buildMessage } from './creative';
import { logEvent, type RadarDb } from './events';
import { checkScope, inAllowedWindow, type SentRef, type Verdict } from './limits';
import { getSettings } from './settings';

/** Envio sem resposta depois disso = resultado incerto (não reenvia sozinho, para não duplicar). */
const STUCK_MS = 10 * 60_000;
const LOCK_KEY = 7_771_001;

type PostFull = RadarPost & {
  destination: RadarDestination;
  offer: RadarOffer & { product: RadarProduct; niche: RadarNiche };
};

export interface PublishDeps {
  prisma: PrismaClient;
  now?: () => Date;
  /** Entrega a publicação reservada ao gateway (comando send-radar-post). */
  dispatch?: (post: { id: string; accountId: string }) => Promise<void>;
}

/**
 * PublishingEngine: fila persistente + agendamento. Cada publicação é "oferta × destino". Todos os limites
 * (intervalo, por hora, por dia; global, por nicho e por destino) valem ao mesmo tempo e são conferidos
 * dentro de uma trava do banco, então dois processos nunca estouram o limite juntos.
 */
export class PublishingEngine {
  constructor(private readonly d: PublishDeps) {}
  private get prisma() {
    return this.d.prisma;
  }
  private now() {
    return (this.d.now ?? (() => new Date()))();
  }

  // ─── Enfileirar ────────────────────────────────────────────────────────

  /** Texto final da oferta (modelo do nicho > modelo global; edição manual vence). */
  async renderFor(offerId: string, db: RadarDb = this.prisma): Promise<string> {
    const offer = await db.radarOffer.findUniqueOrThrow({
      where: { id: offerId },
      include: { product: true, niche: true },
    });
    if (offer.messageOverride) return offer.messageOverride;
    const link = offer.affiliateLinkId
      ? await db.radarAffiliateLink.findUnique({ where: { id: offer.affiliateLinkId } })
      : null;
    const settings = await getSettings(this.prisma);
    return buildMessage({
      template: offer.niche.messageTemplate ?? settings.messageTemplate,
      title: offer.product.title,
      priceCents: offer.priceCents,
      previousPriceCents: offer.previousPriceCents,
      discountPct: offer.discountPct === null ? null : Number(offer.discountPct),
      link: link?.active ? link.url : null,
    });
  }

  /**
   * Põe a oferta aprovada na fila dos destinos escolhidos (só destinos do nicho da oferta).
   * Idempotente: a mesma oferta nunca entra duas vezes no mesmo destino.
   */
  async enqueue(offerId: string, destinationIds?: string[], opts: { scheduledFor?: Date } = {}) {
    const offer = await this.prisma.radarOffer.findUnique({
      where: { id: offerId },
      include: { niche: { include: { destinations: true } } },
    });
    if (!offer) throw new RadarError('NOT_FOUND', 'Oferta não encontrada.');
    if (offer.status !== 'APPROVED')
      throw new RadarError('NOT_APPROVED', 'Só ofertas aprovadas entram na fila.');
    const all = offer.niche.destinations;
    const chosen = destinationIds
      ? all.filter((x) => destinationIds.includes(x.id))
      : all.filter((x) => x.enabled);
    if (destinationIds && chosen.length !== new Set(destinationIds).size)
      throw new RadarError('BAD_DESTINATION', 'Há destino que não pertence ao nicho da oferta.');
    if (!chosen.length) throw new RadarError('NO_DESTINATION', 'Escolha ao menos um destino.');
    const off = chosen.find((x) => !x.enabled);
    if (off) throw new RadarError('DESTINATION_OFF', `O destino "${off.name}" está desativado.`);
    const text = await this.renderFor(offerId);
    const when = opts.scheduledFor ?? this.now();
    const created: string[] = [];
    const skipped: string[] = [];
    for (const dest of chosen) {
      try {
        const post = await this.prisma.radarPost.create({
          data: {
            offerId,
            destinationId: dest.id,
            status: dest.jid ? 'QUEUED' : 'MANUAL',
            scheduledFor: when,
            nextAttemptAt: when,
            messageText: text,
            waitingReason: dest.jid
              ? null
              : 'Destino ainda sem endereço no WhatsApp: publicação manual.',
          },
        });
        created.push(post.id);
        await logEvent(this.prisma, {
          kind: 'post.queued',
          message: `Publicação na fila: ${dest.name}.`,
          nicheId: offer.nicheId,
          productId: offer.productId,
          offerId,
          postId: post.id,
          details: { destinationId: dest.id, scheduledFor: when.toISOString() },
        });
      } catch (e) {
        if ((e as { code?: string }).code === 'P2002') skipped.push(dest.id);
        else throw e;
      }
    }
    return { created, skipped };
  }

  async cancel(postId: string) {
    const r = await this.prisma.radarPost.updateMany({
      where: { id: postId, status: { in: ['QUEUED', 'MANUAL'] } },
      data: { status: 'CANCELED', error: 'Removida da fila por você.' },
    });
    if (r.count !== 1)
      throw new RadarError('NOT_CANCELABLE', 'Só publicações na fila podem ser removidas.');
    await logEvent(this.prisma, {
      kind: 'post.canceled',
      message: 'Publicação removida da fila.',
      postId,
    });
  }

  /** Agenda/antecipa: continua sujeita a todos os limites. */
  async schedule(postId: string, at: Date) {
    const r = await this.prisma.radarPost.updateMany({
      where: { id: postId, status: { in: ['QUEUED', 'MANUAL'] } },
      data: { scheduledFor: at, nextAttemptAt: at },
    });
    if (r.count !== 1)
      throw new RadarError('NOT_SCHEDULABLE', 'Só publicações na fila podem ser agendadas.');
    await logEvent(this.prisma, {
      kind: 'post.scheduled',
      message: `Publicação agendada para ${at.toISOString()}.`,
      postId,
    });
  }

  /** Falhou ou foi cancelada e a oferta continua válida: volta para a fila. */
  async retry(postId: string) {
    const post = await this.prisma.radarPost.findUnique({
      where: { id: postId },
      include: { offer: true, destination: true },
    });
    if (!post || !['FAILED', 'CANCELED'].includes(post.status))
      throw new RadarError(
        'NOT_RETRYABLE',
        'Só publicações com falha ou canceladas voltam para a fila.',
      );
    if (post.offer.status !== 'APPROVED')
      throw new RadarError('NOT_APPROVED', 'A oferta não está mais aprovada.');
    await this.prisma.radarPost.update({
      where: { id: postId },
      data: {
        status: post.destination.jid ? 'QUEUED' : 'MANUAL',
        attempts: 0,
        error: null,
        scheduledFor: this.now(),
        nextAttemptAt: this.now(),
      },
    });
    await logEvent(this.prisma, {
      kind: 'post.requeued',
      message: 'Publicação voltou para a fila.',
      postId,
    });
  }

  /** Você vai publicar à mão: marca como "publicação manual" e deixa o texto pronto. */
  async prepareManual(postId: string) {
    const r = await this.prisma.radarPost.updateMany({
      where: { id: postId, status: { in: ['QUEUED', 'FAILED'] } },
      data: { status: 'MANUAL', waitingReason: 'Publicação manual assistida.' },
    });
    if (r.count !== 1)
      throw new RadarError('NOT_MANUAL', 'Esta publicação não pode virar manual agora.');
  }

  /** Só depois que VOCÊ confirma que publicou à mão, ela passa a "Publicada" (conta nos limites). */
  async confirmManual(postId: string) {
    const now = this.now();
    const r = await this.prisma.radarPost.updateMany({
      where: { id: postId, status: 'MANUAL' },
      data: {
        status: 'SENT',
        sendStartedAt: now,
        sentAt: now,
        providerMessageId: 'manual',
        waitingReason: null,
        error: null,
      },
    });
    if (r.count !== 1)
      throw new RadarError('NOT_MANUAL', 'Só publicações manuais podem ser confirmadas.');
    await logEvent(this.prisma, {
      kind: 'post.sent',
      message: 'Publicação confirmada como feita manualmente.',
      postId,
      details: { manual: true },
    });
  }

  /** Edita o texto da oferta e atualiza as publicações que ainda não saíram. O link de afiliado é obrigatório. */
  async editMessage(offerId: string, text: string | null) {
    const offer = await this.prisma.radarOffer.findUniqueOrThrow({ where: { id: offerId } });
    if (text !== null) {
      const link = offer.affiliateLinkId
        ? await this.prisma.radarAffiliateLink.findUnique({ where: { id: offer.affiliateLinkId } })
        : null;
      if (!link || !text.includes(link.url))
        throw new RadarError(
          'NO_LINK_IN_TEXT',
          'O texto precisa conter o link de afiliado da oferta.',
        );
    }
    await this.prisma.radarOffer.update({
      where: { id: offerId },
      data: { messageOverride: text },
    });
    const fresh = await this.renderFor(offerId);
    await this.prisma.radarPost.updateMany({
      where: { offerId, status: { in: ['QUEUED', 'MANUAL'] } },
      data: { messageText: fresh },
    });
    await logEvent(this.prisma, {
      kind: 'offer.message',
      message: 'Mensagem da oferta editada.',
      offerId,
    });
  }

  // ─── Elegibilidade e limites ───────────────────────────────────────────

  /** Quem já publicou (ou está enviando) nas últimas 36 h: base de todos os limites. */
  private async sentRefs(db: RadarDb): Promise<SentRef[]> {
    const since = new Date(this.now().getTime() - 36 * 3_600_000);
    const rows = await db.radarPost.findMany({
      where: { status: { in: ['SENDING', 'SENT'] }, sendStartedAt: { gt: since } },
      select: {
        offerId: true,
        destinationId: true,
        sendStartedAt: true,
        offer: { select: { nicheId: true } },
      },
    });
    return rows.map((r) => ({
      at: r.sendStartedAt!,
      offerId: r.offerId,
      destinationId: r.destinationId,
      nicheId: r.offer.nicheId,
    }));
  }

  /** Todas as regras, na ordem: pausas → destino → janela → limites (global, nicho, destino). */
  eligibility(post: PostFull, settings: RadarSettings, refs: SentRef[], now: Date): Verdict {
    const { destination: dest, offer } = post;
    const niche = offer.niche;
    if (settings.paused)
      return { ok: false, reason: 'Publicações pausadas (pausa geral).', until: null };
    if (!niche.enabled) return { ok: false, reason: 'Nicho desativado.', until: null };
    if (niche.paused) return { ok: false, reason: `Nicho "${niche.name}" pausado.`, until: null };
    if (!dest.enabled)
      return { ok: false, reason: `Destino "${dest.name}" desativado.`, until: null };
    if (dest.paused) return { ok: false, reason: `Destino "${dest.name}" pausado.`, until: null };
    if (offer.status !== 'APPROVED')
      return { ok: false, reason: 'Oferta não está aprovada.', until: null };
    const win = inAllowedWindow(settings, now);
    if (!win.ok) return { ok: false, reason: win.reason, until: null };

    const others = refs.filter((r) => r.offerId !== offer.id);
    const g = checkScope(
      'Global',
      {
        minIntervalMinutes: settings.minIntervalMinutes,
        maxPerHour: settings.maxPerHour,
        maxPerDay: settings.maxPerDay,
      },
      others,
      now,
      settings.timezone,
      true,
    );
    if (!g.ok) return g;
    const n = checkScope(
      `Nicho ${niche.name}`,
      niche,
      others.filter((r) => r.nicheId === niche.id),
      now,
      settings.timezone,
      true,
    );
    if (!n.ok) return n;
    return checkScope(
      `Destino ${dest.name}`,
      dest,
      refs.filter((r) => r.destinationId === dest.id),
      now,
      settings.timezone,
      false,
    );
  }

  // ─── Ciclo (worker) ────────────────────────────────────────────────────

  /**
   * Um ciclo: recupera envios travados, cancela o que perdeu a validade, reserva o que pode sair agora (respeitando
   * TODOS os limites) e entrega ao gateway. Seguro para rodar em vários processos ao mesmo tempo.
   */
  async tick(): Promise<{ claimed: string[]; waiting: number }> {
    const now = this.now();
    await this.recoverStuck(now);
    const settings = await getSettings(this.prisma);
    await this.housekeeping(now, settings);

    const claimed: PostFull[] = [];
    const waits = new Map<string, string>();
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_KEY})`;
        const due = await tx.radarPost.findMany({
          where: { status: 'QUEUED', scheduledFor: { lte: now }, nextAttemptAt: { lte: now } },
          orderBy: [{ scheduledFor: 'asc' }, { createdAt: 'asc' }],
          take: 200,
          include: { destination: true, offer: { include: { product: true, niche: true } } },
        });
        const refs = await this.sentRefs(tx);
        for (const post of due) {
          const v = this.eligibility(post, settings, refs, now);
          if (!v.ok) {
            if (post.waitingReason !== v.reason) waits.set(post.id, v.reason);
            continue;
          }
          const r = await tx.radarPost.updateMany({
            where: { id: post.id, status: 'QUEUED' },
            data: {
              status: 'SENDING',
              sendStartedAt: now,
              attempts: { increment: 1 },
              waitingReason: null,
            },
          });
          if (r.count !== 1) continue;
          refs.push({
            at: now,
            offerId: post.offerId,
            destinationId: post.destinationId,
            nicheId: post.offer.nicheId,
          });
          claimed.push(post);
        }
      },
      { timeout: 30_000 },
    );
    for (const [id, reason] of waits)
      await this.prisma.radarPost
        .updateMany({ where: { id, status: 'QUEUED' }, data: { waitingReason: reason } })
        .catch(() => undefined);

    for (const post of claimed) {
      await logEvent(this.prisma, {
        kind: 'post.sending',
        message: `Enviando para ${post.destination.name}.`,
        nicheId: post.offer.nicheId,
        productId: post.offer.productId,
        offerId: post.offerId,
        postId: post.id,
        details: { attempt: post.attempts + 1 },
      });
      try {
        await this.d.dispatch?.({ id: post.id, accountId: post.destination.accountId });
      } catch (err) {
        await failPost(
          this.prisma,
          post.id,
          `Não foi possível entregar ao gateway: ${String(err)}`,
          now,
        );
      }
    }
    return { claimed: claimed.map((p) => p.id), waiting: waits.size };
  }

  /** Cancela publicações cuja oferta perdeu a validade (dados velhos, preço mudou, rejeitada). */
  private async housekeeping(now: Date, settings: RadarSettings) {
    const queued = await this.prisma.radarPost.findMany({
      where: { status: { in: ['QUEUED', 'MANUAL'] } },
      include: { offer: { include: { product: true } } },
    });
    const staleBefore = now.getTime() - settings.maxDataAgeMinutes * 60_000;
    const seen = new Set<string>();
    for (const p of queued) {
      const { offer } = p;
      let why: string | null = null;
      if (offer.status !== 'APPROVED' && offer.status !== 'PENDING_REVIEW')
        why = 'A oferta deixou de ser válida.';
      else if (offer.product.priceCents !== offer.priceCents)
        why = 'O preço do produto mudou desde a validação.';
      else if (offer.product.fetchedAt.getTime() < staleBefore)
        why = 'Dados de preço desatualizados: confirme o preço de novo.';
      if (!why) continue;
      await this.prisma.radarPost.updateMany({
        where: { id: p.id, status: { in: ['QUEUED', 'MANUAL'] } },
        data: { status: 'CANCELED', error: why, waitingReason: null },
      });
      if (!seen.has(offer.id)) {
        seen.add(offer.id);
        if (offer.status === 'APPROVED')
          await this.prisma.radarOffer.update({
            where: { id: offer.id },
            data: { status: 'EXPIRED' },
          });
        await logEvent(this.prisma, {
          kind: 'offer.expired',
          message: why,
          nicheId: offer.nicheId,
          productId: offer.productId,
          offerId: offer.id,
        });
      }
    }
  }

  /** Envio que ficou "enviando" sem resposta: resultado incerto. NÃO reenvia sozinho (evita duplicar). */
  private async recoverStuck(now: Date) {
    const stuck = await this.prisma.radarPost.findMany({
      where: { status: 'SENDING', sendStartedAt: { lt: new Date(now.getTime() - STUCK_MS) } },
      select: { id: true, offerId: true },
    });
    for (const s of stuck) {
      const r = await this.prisma.radarPost.updateMany({
        where: { id: s.id, status: 'SENDING' },
        data: {
          status: 'FAILED',
          error:
            'Resultado incerto (envio interrompido). Confira no WhatsApp antes de tentar de novo.',
        },
      });
      if (r.count === 1)
        await logEvent(this.prisma, {
          kind: 'post.uncertain',
          message: 'Envio interrompido: resultado incerto, não será reenviado sozinho.',
          offerId: s.offerId,
          postId: s.id,
        });
    }
  }
}

// ─── Resultado do envio (chamado pelo gateway) ─────────────────────────────

export async function markPostSent(
  prisma: PrismaClient,
  postId: string,
  providerMessageId: string | null,
  now = new Date(),
) {
  const r = await prisma.radarPost.updateMany({
    where: { id: postId, status: 'SENDING' },
    data: { status: 'SENT', sentAt: now, providerMessageId, error: null, waitingReason: null },
  });
  if (r.count !== 1) return false;
  const post = await prisma.radarPost.findUniqueOrThrow({
    where: { id: postId },
    include: { offer: true, destination: true },
  });
  await prisma.radarDestination.update({
    where: { id: post.destinationId },
    data: { lastError: null, ...(post.destination.verifiedAt ? {} : { verifiedAt: now }) },
  });
  await logEvent(prisma, {
    kind: 'post.sent',
    message: `Publicada em ${post.destination.name}.`,
    nicheId: post.offer.nicheId,
    productId: post.offer.productId,
    offerId: post.offerId,
    postId,
    details: { providerMessageId, destinationId: post.destinationId },
  });
  return true;
}

/** Falha de envio: tenta de novo depois do intervalo configurado, até o máximo de tentativas. */
export async function failPost(
  prisma: PrismaClient,
  postId: string,
  error: string,
  now = new Date(),
) {
  const settings = await getSettings(prisma);
  const post = await prisma.radarPost.findUnique({
    where: { id: postId },
    include: { offer: true, destination: true },
  });
  if (!post || post.status !== 'SENDING') return;
  const final = post.attempts >= settings.maxAttempts;
  await prisma.radarPost.update({
    where: { id: postId },
    data: final
      ? { status: 'FAILED', error: error.slice(0, 300), sendStartedAt: null }
      : {
          status: 'QUEUED',
          error: error.slice(0, 300),
          sendStartedAt: null,
          nextAttemptAt: new Date(now.getTime() + settings.retryDelayMinutes * 60_000),
          waitingReason: `Nova tentativa em ${settings.retryDelayMinutes} min.`,
        },
  });
  await prisma.radarDestination.update({
    where: { id: post.destinationId },
    data: { lastError: error.slice(0, 300) },
  });
  await logEvent(prisma, {
    kind: final ? 'post.failed' : 'post.retry',
    message: final ? `Falha definitiva: ${error}` : `Falha (tentativa ${post.attempts}): ${error}`,
    nicheId: post.offer.nicheId,
    productId: post.offer.productId,
    offerId: post.offerId,
    postId,
    details: { attempts: post.attempts, destinationId: post.destinationId },
  });
}
