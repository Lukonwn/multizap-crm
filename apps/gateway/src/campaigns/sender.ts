import type { PrismaClient } from '@multizap/database';
import { isOperationsPaused } from '@multizap/database';
import { refreshCampaignProgress } from '@multizap/database';
import { buildCampaignMessage, e164Digits } from '@multizap/shared';
import type { StorageDriver } from '@multizap/storage';
import { streamToBuffer } from '@multizap/storage';
import { NotConnectedError, type SessionManager } from '../session/manager';

type Log = (msg: string, extra?: Record<string, unknown>) => void;

/**
 * Executa UM envio confirmado pelo administrador (campanha assistida).
 * Revalida tudo no momento do envio: estado da campanha, pausa global,
 * consentimento, descadastramento e conexão da instância.
 */
export class CampaignSender {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly storage: StorageDriver | null,
    private readonly manager: SessionManager,
    private readonly log: Log = () => undefined,
  ) {}

  async send(recipientId: string): Promise<void> {
    const r = await this.prisma.campaignRecipient.findUnique({
      where: { id: recipientId },
      include: {
        contact: true,
        campaignAccount: { include: { campaign: { include: { asset: true, voice: true } } } },
      },
    });
    if (!r || r.status !== 'PENDING' || !r.confirmedAt) return;
    // Reserva atômica: apenas um processamento envia (protege contra jobs duplicados).
    const claimed = await this.prisma.campaignRecipient.updateMany({
      where: { id: r.id, status: 'PENDING', confirmedAt: { not: null } },
      data: { status: 'SENDING' },
    });
    if (claimed.count !== 1) return;
    const child = r.campaignAccount;
    const campaign = child.campaign;

    const unconfirm = (error: string) =>
      this.prisma.campaignRecipient.update({
        where: { id: r.id },
        data: { status: 'PENDING', confirmedAt: null, error },
      });

    if (
      !['READY', 'RUNNING'].includes(campaign.status) ||
      !['READY', 'RUNNING'].includes(child.status)
    ) {
      await unconfirm('Campanha pausada ou encerrada antes do envio.');
      return;
    }
    if (await isOperationsPaused(this.prisma)) {
      await unconfirm('Operações pausadas globalmente.');
      return;
    }

    const optOut = await this.prisma.optOut.findUnique({
      where: { accountId_phoneE164: { accountId: r.accountId, phoneE164: r.contact.phoneE164 } },
    });
    if (r.contact.optedOutAt || optOut || r.contact.consentStatus !== 'GRANTED') {
      await this.prisma.campaignRecipient.update({
        where: { id: r.id },
        data: {
          status: 'SKIPPED',
          error:
            r.contact.consentStatus !== 'GRANTED'
              ? 'Consentimento não está autorizado.'
              : 'Contato descadastrado.',
        },
      });
      await refreshCampaignProgress(this.prisma, child.id);
      return;
    }

    const body = child.body ?? campaign.body ?? '';
    const text = buildCampaignMessage(
      { body, linkUrl: child.linkUrl ?? campaign.linkUrl },
      r.contact,
    );
    const asset = campaign.asset;
    const voice = campaign.voice;
    let image: Buffer | undefined;
    if (asset?.storageKey && this.storage)
      image = await streamToBuffer(await this.storage.get(asset.storageKey));
    let voiceData: Buffer | undefined;
    if (voice) {
      // A mensagem de voz fica no bucket; se sumiu, falha com aviso claro (nada é enviado).
      const available = !!this.storage && (await this.storage.exists(voice.storageKey));
      if (!available) {
        const error = 'A mensagem de voz da campanha não está mais disponível no armazenamento.';
        await this.prisma.campaignRecipient.update({
          where: { id: r.id },
          data: { status: 'FAILED', error },
        });
        await refreshCampaignProgress(this.prisma, child.id);
        this.log('Envio falhou', { recipientId, error });
        return;
      }
      voiceData = await streamToBuffer(await this.storage!.get(voice.storageKey));
    }
    const jid = `${e164Digits(r.contact.phoneE164)}@s.whatsapp.net`;
    const sendsText = !!text || !!image;
    const failure = (err: unknown) =>
      err instanceof NotConnectedError
        ? 'Instância desconectada no momento do envio.'
        : `Falha no envio: ${String((err as Error).message ?? err).slice(0, 200)}`;

    // 1) Texto (com imagem, se houver) — 2) mensagem de voz, como mensagem separada.
    let textResult: { id: string; timestamp: number } | undefined;
    if (sendsText) {
      try {
        textResult = await this.manager.send(r.accountId, jid, {
          text,
          image,
          mimetype: asset?.mimeType ?? undefined,
        });
      } catch (err) {
        const message = failure(err);
        await this.prisma.campaignRecipient.update({
          where: { id: r.id },
          data: { status: 'FAILED', error: message },
        });
        await refreshCampaignProgress(this.prisma, child.id);
        this.log('Envio falhou', { recipientId, error: message });
        return;
      }
    }
    let voiceResult: { id: string; timestamp: number } | undefined;
    let voiceError: string | undefined;
    if (voice && voiceData) {
      try {
        const waveform = Array.isArray(voice.waveform) ? (voice.waveform as number[]) : [];
        voiceResult = await this.manager.send(r.accountId, jid, {
          text: '',
          media: {
            kind: 'audio',
            data: voiceData,
            mimetype: 'audio/ogg; codecs=opus',
            voice: { seconds: voice.seconds ?? 1, waveform },
          },
        });
      } catch (err) {
        voiceError = failure(err);
      }
    }

    const first = textResult ?? voiceResult;
    if (!first) {
      // Só havia voz e ela falhou: nada foi entregue.
      await this.prisma.campaignRecipient.update({
        where: { id: r.id },
        data: { status: 'FAILED', error: voiceError ?? 'Falha no envio.' },
      });
      await refreshCampaignProgress(this.prisma, child.id);
      this.log('Envio falhou', { recipientId, error: voiceError });
      return;
    }

    const sentAt = new Date(first.timestamp * 1000);
    const preview = (text || (voice ? '[Mensagem de voz]' : '')).slice(0, 120);
    await this.prisma.$transaction(async (tx) => {
      const conversation = await tx.conversation.upsert({
        where: { accountId_remoteJid: { accountId: r.accountId, remoteJid: jid } },
        create: {
          accountId: r.accountId,
          contactId: r.contactId,
          remoteJid: jid,
          title: r.contact.name,
          lastMessageAt: sentAt,
          lastMessagePreview: preview,
        },
        update: {
          contactId: r.contactId,
          lastMessageAt: sentAt,
          lastMessagePreview: preview,
        },
      });
      // upsert: o eco da própria sessão pode ter registrado a mensagem antes.
      const record = async (
        result: { id: string; timestamp: number },
        data: {
          type: string;
          body: string | null;
          mediaKey: string | null;
          mediaMime?: string | null;
          mediaSeconds?: number | null;
          mediaSize?: number | null;
          mediaName?: string | null;
        },
        linked: boolean,
      ) => {
        const at = new Date(result.timestamp * 1000);
        const message = await tx.message.upsert({
          where: {
            accountId_providerMessageId: { accountId: r.accountId, providerMessageId: result.id },
          },
          update: { ...data, ...(linked && { campaignRecipientId: r.id }), status: 'SENT' },
          create: {
            accountId: r.accountId,
            conversationId: conversation.id,
            providerMessageId: result.id,
            direction: 'OUTBOUND',
            ...data,
            status: 'SENT',
            ...(linked && { campaignRecipientId: r.id }),
            sentAt: at,
          },
        });
        await tx.messageEvent.create({
          data: { messageId: message.id, accountId: r.accountId, status: 'SENT', occurredAt: at },
        });
      };
      if (textResult)
        await record(
          textResult,
          {
            type: image ? 'image' : 'text',
            body: text,
            mediaKey: asset?.storageKey ?? null,
          },
          true,
        );
      if (voiceResult && voice)
        await record(
          voiceResult,
          {
            type: 'audio',
            body: null,
            mediaKey: voice.storageKey,
            mediaMime: voice.mimeType,
            mediaSeconds: voice.seconds,
            mediaSize: voice.size,
            mediaName: voice.fileName,
          },
          !textResult,
        );
      await tx.campaignRecipient.update({
        where: { id: r.id },
        // Texto enviado mas voz falhou: não reenviar às cegas (evita duplicar o texto).
        data: voiceError
          ? {
              status: 'FAILED',
              sentAt,
              error: `O texto foi enviado, mas a mensagem de voz falhou: ${voiceError}`,
            }
          : { status: 'SENT', sentAt, error: null },
      });
      if (child.status === 'READY')
        await tx.campaignAccount.update({ where: { id: child.id }, data: { status: 'RUNNING' } });
      if (campaign.status === 'READY')
        await tx.campaign.update({
          where: { id: campaign.id },
          data: { status: 'RUNNING', startedAt: campaign.startedAt ?? new Date() },
        });
      await refreshCampaignProgress(tx, child.id);
    });
    this.log('Mensagem enviada', {
      recipientId,
      providerMessageId: first.id,
      voice: !!voiceResult,
      voiceError,
    });
  }

  /**
   * Após um reinício, envios interrompidos no meio (status SENDING) não podem
   * ser confirmados nem repetidos às cegas: marca como falha e orienta conferir.
   */
  async recoverInterrupted(olderThanMs = 60_000): Promise<number> {
    const stuck = await this.prisma.campaignRecipient.findMany({
      where: { status: 'SENDING', updatedAt: { lt: new Date(Date.now() - olderThanMs) } },
      select: { id: true, campaignAccountId: true },
    });
    for (const s of stuck) {
      await this.prisma.campaignRecipient.update({
        where: { id: s.id },
        data: {
          status: 'FAILED',
          error: 'Envio interrompido por reinício. Confira no celular antes de tentar novamente.',
        },
      });
      await refreshCampaignProgress(this.prisma, s.campaignAccountId);
    }
    return stuck.length;
  }
}
