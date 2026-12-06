import type { PrismaClient } from '@multizap/database';
import { isOperationsPaused } from '@multizap/database';
import { failPost, getSettings, logEvent, markPostSent } from '@multizap/radar';
import { NotConnectedError, type SessionManager } from '../session/manager';
import { fetchProductImage } from './image';

type Log = (msg: string, extra?: Record<string, unknown>) => void;

/**
 * Publica uma oferta já reservada pelo worker em um grupo ou canal da instância. Tudo é conferido DE NOVO na
 * hora de enviar (o que vale é o estado de agora) e só vira "publicada" quando o WhatsApp confirma o envio.
 * Grupos e canais são adaptadores independentes: cada um valida o endereço do seu tipo.
 */
export class RadarPublisher {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly manager: SessionManager,
    private readonly log: Log = () => undefined,
    private readonly image: typeof fetchProductImage = fetchProductImage,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Devolve à fila sem gastar tentativa (pausa/estado mudou entre a reserva e o envio). */
  private async release(postId: string, reason: string, delayMin = 2) {
    await this.prisma.radarPost.updateMany({
      where: { id: postId, status: 'SENDING' },
      data: {
        status: 'QUEUED',
        attempts: { decrement: 1 },
        sendStartedAt: null,
        waitingReason: reason,
        nextAttemptAt: new Date(this.now().getTime() + delayMin * 60_000),
      },
    });
  }

  async send(postId: string): Promise<void> {
    const post = await this.prisma.radarPost.findUnique({
      where: { id: postId },
      include: {
        destination: { include: { account: true } },
        offer: { include: { product: true, niche: true } },
      },
    });
    if (!post || post.status !== 'SENDING') return; // já tratado: nunca envia duas vezes
    const { destination: dest, offer } = post;
    const settings = await getSettings(this.prisma);
    if (settings.paused || (await isOperationsPaused(this.prisma)))
      return this.release(postId, 'Publicações pausadas.');
    if (!dest.enabled || dest.paused || !offer.niche.enabled || offer.niche.paused)
      return this.release(postId, 'Destino ou nicho pausado/desativado.');
    if (offer.status !== 'APPROVED') {
      await this.prisma.radarPost.updateMany({
        where: { id: postId, status: 'SENDING' },
        data: { status: 'CANCELED', error: 'A oferta deixou de estar aprovada.' },
      });
      return;
    }
    const now = this.now();
    try {
      const jid = dest.jid;
      const okJid =
        dest.kind === 'GROUP' ? /@g\.us$/.test(jid ?? '') : /@newsletter$/.test(jid ?? '');
      if (!jid || !okJid)
        throw new Error('O destino não tem um endereço válido para o tipo escolhido.');
      if (dest.account.status !== 'CONNECTED') throw new NotConnectedError();
      // Preço que mudou depois da reserva não é publicado.
      if (offer.product.priceCents !== offer.priceCents)
        throw new Error('O preço do produto mudou desde a validação.');
      if (!offer.product.imageUrl) throw new Error('Produto sem imagem.');
      const img = await this.image(offer.product.imageUrl);
      const sent = await this.manager.send(dest.accountId, jid, {
        text: post.messageText,
        media: { kind: 'image', data: img.data, mimetype: img.mimetype },
      });
      await markPostSent(this.prisma, postId, sent.id, now);
    } catch (err) {
      const message =
        err instanceof NotConnectedError
          ? 'A instância não está conectada.'
          : String(err instanceof Error ? err.message : err);
      this.log('Radar: publicação falhou', { postId, err: message });
      await failPost(this.prisma, postId, message, now);
    }
  }

  /** Lê os grupos da instância e atualiza a lista usada para escolher destinos. */
  async syncGroups(accountId: string): Promise<void> {
    try {
      const groups = await this.manager.listGroups(accountId);
      const now = this.now();
      for (const g of groups)
        await this.prisma.radarKnownGroup.upsert({
          where: { accountId_jid: { accountId, jid: g.jid } },
          update: { name: g.name, participants: g.participants, syncedAt: now },
          create: {
            accountId,
            jid: g.jid,
            name: g.name,
            participants: g.participants,
            syncedAt: now,
          },
        });
      // Grupos que sumiram da lista (a instância saiu deles) deixam de aparecer.
      await this.prisma.radarKnownGroup.deleteMany({
        where: { accountId, jid: { notIn: groups.map((g) => g.jid) } },
      });
      await logEvent(this.prisma, {
        kind: 'destination.synced',
        message: `${groups.length} grupo(s) sincronizado(s).`,
        details: { accountId },
      });
    } catch (err) {
      await logEvent(this.prisma, {
        kind: 'destination.sync_failed',
        message: `Não foi possível ler os grupos: ${String(err instanceof Error ? err.message : err)}`,
        details: { accountId },
      });
    }
  }

  /** Resolve o endereço do canal a partir do convite e grava no destino. */
  async resolveChannel(destinationId: string): Promise<void> {
    const dest = await this.prisma.radarDestination.findUnique({ where: { id: destinationId } });
    if (!dest || dest.kind !== 'CHANNEL' || !dest.inviteCode) return;
    try {
      const meta = await this.manager.resolveChannel(dest.accountId, dest.inviteCode);
      if (!meta) throw new Error('Canal não encontrado para este convite.');
      await this.prisma.radarDestination.update({
        where: { id: destinationId },
        data: { jid: meta.jid, lastError: null },
      });
      await logEvent(this.prisma, {
        kind: 'destination.resolved',
        message: `Canal "${meta.name}" encontrado.`,
        nicheId: dest.nicheId,
        details: { destinationId },
      });
    } catch (err) {
      const message = String(err instanceof Error ? err.message : err);
      await this.prisma.radarDestination.update({
        where: { id: destinationId },
        data: { lastError: message.slice(0, 300) },
      });
      await logEvent(this.prisma, {
        kind: 'destination.resolve_failed',
        message: `Canal não resolvido: ${message}`,
        nicheId: dest.nicheId,
        details: { destinationId },
      });
    }
  }
}
