import type { PrismaClient } from '@multizap/database';
import type { StorageDriver } from '@multizap/storage';
import { streamToBuffer } from '@multizap/storage';
import { NotConnectedError, type SessionManager } from '../session/manager';
import type { OutgoingMessage } from '../session/types';

type Log = (msg: string, extra?: Record<string, unknown>) => void;

const MEDIA_PREVIEW: Record<string, string> = {
  image: '[Imagem]',
  audio: '[Mensagem de voz]',
  video: '[Vídeo]',
  document: '[Arquivo]',
};

/** Envia uma resposta (texto, imagem ou mensagem de voz) do administrador na Central de Mensagens. */
export class ReplySender {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly storage: StorageDriver | null,
    private readonly manager: SessionManager,
    private readonly log: Log = () => undefined,
  ) {}

  async send(messageId: string): Promise<void> {
    const msg = await this.prisma.message.findUnique({
      where: { id: messageId },
      include: { conversation: true },
    });
    if (!msg || msg.status !== 'PENDING' || !msg.providerMessageId.startsWith('pending:')) return;
    // Reserva: apenas um processamento envia esta resposta.
    const claimed = await this.prisma.message.updateMany({
      where: { id: msg.id, status: 'PENDING', providerMessageId: msg.providerMessageId },
      data: { providerMessageId: `sending:${msg.id}` },
    });
    if (claimed.count !== 1) return;

    let result: { id: string; timestamp: number };
    try {
      result = await this.manager.send(
        msg.accountId,
        msg.conversation.remoteJid,
        await this.outgoing(msg),
      );
    } catch (err) {
      await this.prisma.message.update({
        where: { id: msg.id },
        data: { status: 'FAILED', providerMessageId: `failed:${msg.id}` },
      });
      await this.prisma.messageEvent.create({
        data: {
          messageId: msg.id,
          accountId: msg.accountId,
          status: 'FAILED',
          occurredAt: new Date(),
          details: {
            error:
              err instanceof NotConnectedError
                ? 'Instância desconectada'
                : String(err).slice(0, 200),
          },
        },
      });
      this.log('Resposta não enviada', { messageId, err: String(err) });
      return;
    }

    const sentAt = new Date(result.timestamp * 1000);
    await this.prisma.$transaction(async (tx) => {
      // A própria sessão pode ter registrado o eco da mensagem antes desta transação.
      const echo = await tx.message.findUnique({
        where: {
          accountId_providerMessageId: { accountId: msg.accountId, providerMessageId: result.id },
        },
      });
      if (echo) {
        // Preserva a marca de "enviada pela IA" ao trocar a mensagem pendente pelo eco.
        await tx.aiMessageLink.updateMany({
          where: { messageId: msg.id },
          data: { messageId: echo.id },
        });
        await tx.message.delete({ where: { id: msg.id } });
        await tx.message.update({
          where: { id: echo.id },
          data: {
            body: msg.body,
            status: echo.status === 'RECEIVED' ? 'SENT' : echo.status,
            // Mantém a mídia que o administrador enviou (a do eco seria uma cópia baixada).
            ...(msg.mediaKey && {
              type: msg.type,
              mediaKey: msg.mediaKey,
              mediaMime: msg.mediaMime,
              mediaSeconds: msg.mediaSeconds,
              mediaSize: msg.mediaSize,
              mediaName: msg.mediaName,
            }),
          },
        });
        await tx.messageEvent.create({
          data: {
            messageId: echo.id,
            accountId: msg.accountId,
            status: 'SENT',
            occurredAt: sentAt,
          },
        });
      } else {
        await tx.message.update({
          where: { id: msg.id },
          data: { providerMessageId: result.id, status: 'SENT', sentAt },
        });
        await tx.messageEvent.create({
          data: { messageId: msg.id, accountId: msg.accountId, status: 'SENT', occurredAt: sentAt },
        });
      }
      await tx.conversation.update({
        where: { id: msg.conversationId },
        data: {
          status: 'ANSWERED',
          lastMessageAt: sentAt,
          lastMessagePreview:
            `${MEDIA_PREVIEW[msg.type] ? `${MEDIA_PREVIEW[msg.type]} ` : ''}${msg.body ?? ''}`
              .trim()
              .slice(0, 120),
        },
      });
    });
  }

  /** Monta o conteúdo a enviar: lê a mídia do bucket quando houver. */
  private async outgoing(msg: {
    type: string;
    body: string | null;
    mediaKey: string | null;
    mediaMime: string | null;
    mediaSeconds: number | null;
    mediaName?: string | null;
  }): Promise<OutgoingMessage> {
    if (!msg.mediaKey) return { text: msg.body ?? '' };
    if (!this.storage) throw new Error('Armazenamento indisponível para enviar a mídia.');
    const data = await streamToBuffer(await this.storage.get(msg.mediaKey));
    if (msg.type === 'image')
      return {
        text: msg.body ?? '',
        media: { kind: 'image', data, mimetype: msg.mediaMime ?? 'image/jpeg' },
      };
    if (msg.type === 'video' || msg.type === 'document')
      return {
        text: msg.body ?? '',
        media: {
          kind: msg.type,
          data,
          mimetype: msg.mediaMime ?? 'application/octet-stream',
          fileName: msg.mediaName ?? undefined,
        },
      };
    // Áudio sem duração (arquivo de áudio de um fluxo): vai como áudio comum, não como mensagem de voz.
    if (msg.type === 'audio' && msg.mediaSeconds === null)
      return {
        text: '',
        media: { kind: 'audio', data, mimetype: msg.mediaMime ?? 'audio/mpeg' },
      };
    if (msg.type === 'audio') {
      const upload = await this.prisma.mediaUpload.findFirst({
        where: { storageKey: msg.mediaKey },
        select: { waveform: true, seconds: true },
      });
      const waveform = Array.isArray(upload?.waveform) ? (upload.waveform as number[]) : [];
      return {
        text: '',
        media: {
          kind: 'audio',
          data,
          mimetype: 'audio/ogg; codecs=opus',
          voice: { seconds: msg.mediaSeconds ?? upload?.seconds ?? 1, waveform },
        },
      };
    }
    throw new Error('Tipo de mídia não suportado para envio.');
  }
}
