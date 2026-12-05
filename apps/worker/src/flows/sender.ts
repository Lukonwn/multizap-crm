import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@multizap/database';
import type { GatewayCommand } from '@multizap/shared';
import type { StorageDriver } from '@multizap/storage';
import type { FlowSender } from '@multizap/flows';

/**
 * Entrega as mensagens do fluxo pelo mesmo caminho das respostas da Central/IA:
 * cria a mensagem pendente e manda o gateway enviar (ele respeita pausa, limites e descadastro).
 */
export function createFlowSender(deps: {
  prisma: PrismaClient;
  storage?: StorageDriver;
  gateway: { send(cmd: GatewayCommand): Promise<unknown> };
  now?: () => number;
}): FlowSender {
  const { prisma, gateway } = deps;
  const now = deps.now ?? Date.now;
  const emit = async (
    conversationId: string,
    data: {
      type: 'text' | 'image' | 'video' | 'audio' | 'document';
      body: string;
      media?: { key: string; mime: string; size: number; name: string };
    },
  ) => {
    const conv = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversationId },
      select: { accountId: true },
    });
    const msg = await prisma.message.create({
      data: {
        accountId: conv.accountId,
        conversationId,
        providerMessageId: `pending:${randomUUID()}`,
        direction: 'OUTBOUND',
        type: data.type,
        body: data.body,
        ...(data.media && {
          mediaKey: data.media.key,
          mediaMime: data.media.mime,
          mediaSize: data.media.size,
          mediaName: data.media.name,
        }),
        status: 'PENDING',
        sentAt: new Date(now()),
      },
    });
    await gateway.send({ type: 'send-reply', accountId: conv.accountId, messageId: msg.id });
  };
  return {
    sendText: (conversationId, text) => emit(conversationId, { type: 'text', body: text }),
    sendMedia: async (conversationId, m) => {
      const asset = await prisma.asset.findUnique({ where: { id: m.assetId } });
      if (!asset) throw new Error('Arquivo da biblioteca não encontrado.');
      if (!asset.storageKey) {
        // Arquivo "de texto/link" da biblioteca: manda o conteúdo como mensagem.
        const body = asset.textContent ?? asset.url ?? '';
        if (!body) throw new Error(`O item "${asset.name}" não tem arquivo para enviar.`);
        return emit(conversationId, {
          type: 'text',
          body: [m.caption, body].filter(Boolean).join('\n'),
        });
      }
      const mime = asset.mimeType ?? 'application/octet-stream';
      const type = mime.startsWith('image/')
        ? 'image'
        : mime.startsWith('video/')
          ? 'video'
          : mime.startsWith('audio/')
            ? 'audio'
            : 'document';
      await emit(conversationId, {
        type,
        body: m.caption,
        media: {
          key: asset.storageKey,
          mime,
          size: Number(asset.sizeBytes ?? 0),
          name: asset.name,
        },
      });
    },
    presence: async (conversationId, state) => {
      const conv = await prisma.conversation.findUniqueOrThrow({
        where: { id: conversationId },
        select: { accountId: true, remoteJid: true },
      });
      await gateway.send({
        type: 'send-presence',
        accountId: conv.accountId,
        jid: conv.remoteJid,
        state,
      });
    },
    sendImage: async (conversationId, png, caption) => {
      if (!deps.storage) return emit(conversationId, { type: 'text', body: caption });
      const key = `media/out/${randomUUID()}.png`;
      await deps.storage.put(key, png, { contentType: 'image/png' });
      await emit(conversationId, {
        type: 'image',
        body: caption,
        media: { key, mime: 'image/png', size: png.length, name: 'pix-qrcode.png' },
      });
    },
  };
}
