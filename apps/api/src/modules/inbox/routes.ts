import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Prisma, PrismaClient } from '@multizap/database';
import { isOperationsPaused } from '@multizap/database';
import {
  CONVERSATION_FILTERS,
  MAX_MESSAGE_LENGTH,
  type ConversationDTO,
  type MessageDTO,
  type ReplyPermission,
} from '@multizap/shared';
import { safeFileName } from '@multizap/media';
import { requireAccount } from '../../lib/accounts';
import { AppError, Errors } from '../../lib/errors';
import { parse } from '../../lib/validate';
import { audit } from '../audit/service';
import { contactInclude, toContactDTO } from '../contacts/dto';
import { pauseAiForHuman } from '../ai/takeover';

const idParams = z.object({ id: z.string().uuid('Conversa inválida.') });

export const convInclude = {
  account: {
    select: { id: true, name: true, status: true, connectionType: true, disabledAt: true },
  },
  contact: { select: { id: true, name: true, phoneE164: true, optedOutAt: true } },
} satisfies Prisma.ConversationInclude;
export type ConvRow = Prisma.ConversationGetPayload<{ include: typeof convInclude }>;

const MEDIA_TYPES: Record<string, string> = {
  webp: 'image/webp',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  ogg: 'audio/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  amr: 'audio/amr',
  wav: 'audio/wav',
};

/** Tipo de conteúdo pela extensão da chave (só tipos de imagem e áudio conhecidos). */
export function mediaContentType(key: string): string {
  return MEDIA_TYPES[key.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}

function phoneOf(c: ConvRow): string | null {
  if (c.contact?.phoneE164) return c.contact.phoneE164;
  if (c.phoneE164) return c.phoneE164;
  const [user, server] = c.remoteJid.split('@');
  return server === 's.whatsapp.net' && user ? `+${user}` : null;
}

function toConversationDTO(c: ConvRow): ConversationDTO {
  return {
    id: c.id,
    accountId: c.accountId,
    accountName: c.account.name,
    contactId: c.contactId,
    contactName: c.contact?.name ?? null,
    phoneE164: phoneOf(c),
    photoUrl: c.photoKey ? `/api/conversations/${c.id}/photo` : null,
    title: c.title,
    status: c.status,
    unreadCount: c.unreadCount,
    lastMessageAt: c.lastMessageAt?.toISOString() ?? null,
    lastMessagePreview: c.lastMessagePreview,
  };
}

/** Quando é permitido responder a uma conversa (regras do canal e de consentimento). */
export async function replyPermissionFor(
  prisma: PrismaClient,
  c: ConvRow,
): Promise<ReplyPermission> {
  if (c.account.connectionType !== 'WHATSAPP_WEB')
    return { allowed: false, reason: 'Aparelho apenas cadastrado: responda pelo celular.' };
  if (c.account.disabledAt) return { allowed: false, reason: 'A instância está desativada.' };
  if (c.account.status !== 'CONNECTED')
    return { allowed: false, reason: 'A instância não está conectada.' };
  if (await isOperationsPaused(prisma))
    return { allowed: false, reason: 'As operações estão pausadas globalmente.' };
  // Descadastrado (no contato do CRM ou na lista de descadastros da instância).
  const phone = phoneOf(c);
  const optOut = phone
    ? await prisma.optOut.findUnique({
        where: { accountId_phoneE164: { accountId: c.accountId, phoneE164: phone } },
        select: { createdAt: true },
      })
    : null;
  const optedOutAt = c.contact?.optedOutAt ?? optOut?.createdAt ?? null;
  if (optedOutAt) {
    // Só volta a receber resposta se escrever novamente depois do pedido.
    const after = await prisma.message.count({
      where: { conversationId: c.id, direction: 'INBOUND', sentAt: { gt: optedOutAt } },
    });
    if (!after)
      return {
        allowed: false,
        reason:
          'O contato pediu descadastramento. Só é possível responder se ele escrever novamente.',
      };
  }
  return { allowed: true, reason: null };
}

export async function inboxRoutes(app: FastifyInstance) {
  const { prisma } = app;
  const auth = { preHandler: app.requireAuth };

  const load = async (id: string) => {
    const c = await prisma.conversation.findUnique({ where: { id }, include: convInclude });
    if (!c) throw Errors.notFound('Conversa não encontrada.');
    return c;
  };

  const replyPermission = (c: ConvRow) => replyPermissionFor(prisma, c);

  app.get('/conversations', auth, async (req) => {
    const q = parse(
      z.object({
        accountId: z.string().uuid().optional(),
        filter: z.enum(CONVERSATION_FILTERS).default('all'),
        q: z.string().trim().max(100).optional(),
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(40),
      }),
      req.query,
    );
    const where: Prisma.ConversationWhereInput = {
      // Conversas abertas por "Nova conversa" só aparecem depois da primeira mensagem.
      lastMessageAt: { not: null },
      ...(q.accountId && { accountId: q.accountId }),
      ...(q.filter === 'unread' && { unreadCount: { gt: 0 } }),
      ...(q.filter === 'pending' && { status: 'PENDING' }),
      ...(q.filter === 'answered' && { status: 'ANSWERED' }),
      ...(q.filter === 'closed' && { status: 'CLOSED' }),
      ...(q.filter !== 'closed' && q.filter !== 'all' && { NOT: { status: 'CLOSED' } }),
    };
    if (q.q) {
      const digits = q.q.replace(/\D/g, '');
      where.OR = [
        { title: { contains: q.q, mode: 'insensitive' } },
        { contact: { name: { contains: q.q, mode: 'insensitive' } } },
        ...(digits.length >= 3
          ? [{ remoteJid: { contains: digits } }, { contact: { phoneE164: { contains: digits } } }]
          : []),
      ];
    }
    const [rows, total] = await Promise.all([
      prisma.conversation.findMany({
        where,
        include: convInclude,
        orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      prisma.conversation.count({ where }),
    ]);
    return { items: rows.map(toConversationDTO), total };
  });

  /**
   * "Nova conversa": abre (ou cria) a conversa individual com um número da instância,
   * como no WhatsApp Web. Não envia nada, não cria contato do CRM e não altera
   * consentimento; o envio segue as mesmas regras das respostas.
   */
  app.post('/accounts/:accountId/conversations/start', auth, async (req, reply) => {
    const account = await requireAccount(app, req);
    const { phoneE164 } = parse(
      z.object({ phoneE164: z.string().regex(/^\+\d{8,15}$/, 'Telefone inválido.') }),
      req.body,
    );
    const acc = await prisma.account.findUniqueOrThrow({
      where: { id: account.id },
      select: { connectionType: true },
    });
    if (acc.connectionType !== 'WHATSAPP_WEB')
      throw new AppError(
        409,
        'NOT_WHATSAPP_WEB',
        'Esta instância é apenas um aparelho cadastrado.',
      );

    const jid = `${phoneE164.slice(1)}@s.whatsapp.net`;
    const identity = await prisma.waIdentity.findFirst({
      where: { accountId: account.id, phoneE164 },
    });
    const existing = await prisma.conversation.findFirst({
      where: {
        accountId: account.id,
        OR: [
          { remoteJid: jid },
          { phoneE164 },
          ...(identity?.lid ? [{ remoteJid: identity.lid }] : []),
        ],
      },
      include: convInclude,
    });
    if (existing) return { conversation: toConversationDTO(existing), created: false };

    const contact = await prisma.contact.findUnique({
      where: { accountId_phoneE164: { accountId: account.id, phoneE164 } },
      select: { id: true, name: true },
    });
    const created = await prisma.conversation.create({
      data: {
        accountId: account.id,
        remoteJid: jid,
        phoneE164,
        contactId: contact?.id ?? null,
        title:
          identity?.savedName ??
          identity?.verifiedName ??
          identity?.pushName ??
          contact?.name ??
          null,
        status: 'OPEN',
      },
      include: convInclude,
    });
    await audit(prisma, req, {
      action: 'conversation.started',
      actorId: req.auth!.user.id,
      entityType: 'conversation',
      entityId: created.id,
      accountId: account.id,
    });
    reply.code(201);
    return { conversation: toConversationDTO(created), created: true };
  });

  app.get('/conversations/unread', auth, async () => ({
    conversations: await prisma.conversation.count({ where: { unreadCount: { gt: 0 } } }),
  }));

  app.get('/conversations/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const c = await load(id);
    const contact = c.contactId
      ? await prisma.contact.findUnique({ where: { id: c.contactId }, include: contactInclude })
      : null;
    return {
      conversation: toConversationDTO(c),
      contact: contact ? toContactDTO(contact) : null,
      reply: await replyPermission(c),
    };
  });

  app.get('/conversations/:id/messages', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const { before, limit } = parse(
      z.object({
        before: z.coerce.date().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
      }),
      req.query,
    );
    await load(id);
    const rows = await prisma.message.findMany({
      where: { conversationId: id, ...(before && { sentAt: { lt: before } }) },
      orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: { aiLink: { select: { id: true } } },
    });
    const hasMore = rows.length > limit;
    const items: MessageDTO[] = rows
      .slice(0, limit)
      .reverse()
      .map((m) => ({
        id: m.id,
        direction: m.direction,
        type: m.type,
        body: m.body,
        status: m.status,
        hasMedia: !!m.mediaKey,
        mediaSeconds: m.mediaSeconds,
        mediaName: m.mediaName,
        fromCampaign: !!m.campaignRecipientId,
        byAi: !!m.aiLink,
        sentAt: m.sentAt.toISOString(),
      }));
    return { items, hasMore };
  });

  app.post('/conversations/:id/read', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    await prisma.conversation.update({ where: { id }, data: { unreadCount: 0 } }).catch(() => {
      throw Errors.notFound('Conversa não encontrada.');
    });
    return { ok: true };
  });

  app.post('/conversations/:id/status', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const { status } = parse(z.object({ status: z.enum(['CLOSED', 'OPEN']) }), req.body);
    const c = await load(id);
    const updated = await prisma.conversation.update({
      where: { id: c.id },
      data: { status, ...(status === 'CLOSED' && { unreadCount: 0 }) },
      include: convInclude,
    });
    await audit(prisma, req, {
      action: status === 'CLOSED' ? 'conversation.closed' : 'conversation.reopened',
      actorId: req.auth!.user.id,
      entityType: 'conversation',
      entityId: id,
      accountId: c.accountId,
    });
    return { conversation: toConversationDTO(updated) };
  });

  /** Resposta escrita pelo administrador (envio individual). */
  app.post('/conversations/:id/messages', auth, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const { text, mediaId } = parse(
      z
        .object({
          text: z
            .string()
            .trim()
            .max(MAX_MESSAGE_LENGTH, `Máximo de ${MAX_MESSAGE_LENGTH} caracteres.`)
            .default(''),
          mediaId: z.string().uuid('Mídia inválida.').optional(),
        })
        .refine((v) => v.text.length > 0 || !!v.mediaId, {
          message: 'Escreva a mensagem.',
          path: ['text'],
        }),
      req.body,
    );
    const c = await load(id);
    const permission = await replyPermission(c);
    if (!permission.allowed) throw new AppError(409, 'REPLY_NOT_ALLOWED', permission.reason!);
    if (!app.gateway || !(await app.gateway.isAlive())) {
      throw new AppError(
        503,
        'GATEWAY_UNAVAILABLE',
        'O serviço de conexões está indisponível no momento.',
      );
    }
    const upload = mediaId ? await prisma.mediaUpload.findUnique({ where: { id: mediaId } }) : null;
    if (mediaId && !upload)
      throw Errors.notFound('Mídia não encontrada. Anexe o arquivo novamente.');
    if (upload && !(await app.storage?.exists(upload.storageKey)))
      throw new AppError(
        410,
        'MEDIA_GONE',
        'Esta mídia não está mais disponível. Anexe o arquivo novamente.',
      );
    // Proteção contra envio duplicado: cada mídia preparada só pode ser enviada uma vez.
    if (upload) {
      const claim = await prisma.mediaUpload.updateMany({
        where: { id: upload.id, consumedAt: null },
        data: { consumedAt: new Date() },
      });
      if (claim.count !== 1)
        throw new AppError(409, 'MEDIA_ALREADY_SENT', 'Esta mídia já foi enviada.');
    }
    const m = await prisma.message.create({
      data: {
        accountId: c.accountId,
        conversationId: c.id,
        providerMessageId: `pending:${randomUUID()}`,
        direction: 'OUTBOUND',
        type: upload ? (upload.kind === 'VOICE' ? 'audio' : 'image') : 'text',
        // Mensagem de voz do WhatsApp não tem legenda.
        body: upload?.kind === 'VOICE' ? null : text,
        ...(upload && {
          mediaKey: upload.storageKey,
          mediaMime: upload.mimeType,
          mediaSeconds: upload.seconds,
          mediaSize: upload.size,
          mediaName: upload.fileName,
        }),
        status: 'PENDING',
        sentAt: new Date(),
      },
    });
    await prisma.conversation.update({ where: { id: c.id }, data: { unreadCount: 0 } });
    // MultiZap AI: quando uma pessoa responde, a IA se afasta desta conversa.
    await pauseAiForHuman(prisma, c.id);
    await app.gateway.send({ type: 'send-reply', accountId: c.accountId, messageId: m.id });
    await audit(prisma, req, {
      action: 'conversation.replied',
      actorId: req.auth!.user.id,
      entityType: 'message',
      entityId: m.id,
      accountId: c.accountId,
    });
    reply.code(202);
    const dto: MessageDTO = {
      id: m.id,
      direction: 'OUTBOUND',
      type: m.type,
      body: m.body,
      status: 'PENDING',
      hasMedia: !!upload,
      mediaSeconds: m.mediaSeconds,
      mediaName: m.mediaName,
      fromCampaign: false,
      sentAt: m.sentAt.toISOString(),
    };
    return { message: dto };
  });

  /** Foto de perfil guardada no bucket (obtida do WhatsApp para conversas existentes). */
  app.get('/conversations/:id/photo', auth, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const c = await prisma.conversation.findUnique({ where: { id }, select: { photoKey: true } });
    if (!c?.photoKey) throw Errors.notFound('Foto não disponível.');
    if (!app.storage) throw new AppError(503, 'STORAGE_UNAVAILABLE', 'Armazenamento indisponível.');
    reply
      .header('content-type', 'image/jpeg')
      .header('cache-control', 'private, max-age=86400')
      .header('content-security-policy', "default-src 'none'; sandbox");
    return reply.send(await app.storage.get(c.photoKey));
  });

  app.get('/messages/:id/media', auth, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const { download } = parse(z.object({ download: z.enum(['1']).optional() }), req.query);
    const m = await prisma.message.findUnique({ where: { id } });
    if (!m?.mediaKey) throw Errors.notFound('Mídia não disponível.');
    if (!app.storage) throw new AppError(503, 'STORAGE_UNAVAILABLE', 'Armazenamento indisponível.');
    // Mídias antigas podem ter saído do bucket: avisa com clareza em vez de falhar no escuro.
    if (!(await app.storage.exists(m.mediaKey)))
      throw new AppError(410, 'MEDIA_GONE', 'Esta mídia não está mais disponível para download.');
    const type = m.mediaMime?.startsWith('audio/ogg')
      ? 'audio/ogg'
      : (m.mediaMime ?? mediaContentType(m.mediaKey));
    reply
      .header('content-type', type)
      .header('cache-control', 'private, max-age=86400')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox");
    if (download) {
      const ext = m.mediaKey.split('.').pop()?.toLowerCase() || 'bin';
      const base = safeFileName(
        m.mediaName ?? '',
        `${m.type === 'audio' ? 'audio' : 'midia'}-${m.id.slice(0, 8)}.${ext}`,
      );
      reply.header(
        'content-disposition',
        `attachment; filename="${base.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(base)}`,
      );
    }
    return reply.send(await app.storage.get(m.mediaKey));
  });
}
