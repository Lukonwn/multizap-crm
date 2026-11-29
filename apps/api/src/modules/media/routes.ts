import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { MediaUpload } from '@multizap/database';
import { MediaError, assertImage, convertToVoiceNote, safeFileName } from '@multizap/media';
import type { MediaUploadDTO } from '@multizap/shared';
import { AppError, Errors } from '../../lib/errors';
import { parse } from '../../lib/validate';
import { audit } from '../audit/service';

const idParams = z.object({ id: z.string().uuid('Identificador inválido.') });
const EXT: Record<string, string> = { jpeg: 'jpg', png: 'png', webp: 'webp' };

export function toMediaUploadDTO(u: MediaUpload): MediaUploadDTO {
  return {
    id: u.id,
    kind: u.kind,
    fileName: u.fileName,
    mimeType: u.mimeType,
    size: u.size,
    seconds: u.seconds,
    waveform: Array.isArray(u.waveform) ? (u.waveform as number[]) : null,
  };
}

const STATUS: Record<MediaError['code'], number> = {
  UNSUPPORTED_TYPE: 415,
  TOO_LARGE: 413,
  TOO_LONG: 422,
  CORRUPT: 422,
  CONVERSION_FAILED: 500,
  FFMPEG_UNAVAILABLE: 503,
  EMPTY: 400,
};

/**
 * Mídias para envio (imagem e mensagem de voz). O arquivo é validado pelo conteúdo,
 * áudios são convertidos de verdade para OGG/Opus e tudo fica no bucket (sobrevive a deploys).
 */
export async function mediaRoutes(app: FastifyInstance) {
  const { prisma, config } = app;
  const auth = { preHandler: app.requireAuth };

  const storage = () => {
    if (!app.storage)
      throw new AppError(503, 'STORAGE_UNAVAILABLE', 'Armazenamento de arquivos não configurado.');
    return app.storage;
  };

  app.post('/media/upload', auth, async (req, reply) => {
    const store = storage();
    const file = await req
      .file({
        limits: {
          fileSize: Math.max(config.maxMediaImageBytes, config.maxMediaAudioBytes) + 1,
        },
      })
      .catch(() => undefined);
    if (!file) throw new AppError(400, 'FILE_REQUIRED', 'Selecione um arquivo.');
    const rawKind = file.fields.kind && 'value' in file.fields.kind ? file.fields.kind.value : '';
    const { kind } = parse(z.object({ kind: z.enum(['image', 'voice']) }), { kind: rawKind });
    const limit = kind === 'image' ? config.maxMediaImageBytes : config.maxMediaAudioBytes;
    const buf = await file.toBuffer();
    if (file.file.truncated || buf.length > limit)
      throw new AppError(
        413,
        'FILE_TOO_LARGE',
        `Arquivo maior que o limite de ${Math.round(limit / 1048576)} MB.`,
      );
    const originalName = safeFileName(file.filename ?? '', kind === 'image' ? 'imagem' : 'audio');

    try {
      let row: MediaUpload;
      if (kind === 'image') {
        const img = assertImage(buf, config.maxMediaImageBytes);
        const sha256 = createHash('sha256').update(buf).digest('hex');
        const key = `media/out/${randomUUID()}.${EXT[img.kind]}`;
        await store.put(key, buf, { contentType: img.mimeType });
        row = await prisma.mediaUpload.create({
          data: {
            kind: 'IMAGE',
            storageKey: key,
            mimeType: img.mimeType,
            fileName: originalName,
            size: img.size,
            sha256,
          },
        });
      } else {
        const voice = await convertToVoiceNote(buf, {
          maxAudioBytes: config.maxMediaAudioBytes,
          maxAudioSeconds: config.maxMediaAudioSeconds,
        });
        const key = `media/out/${randomUUID()}.ogg`;
        await store.put(key, voice.buffer, { contentType: 'audio/ogg' });
        const base = originalName.replace(/\.[^.]+$/, '') || 'audio';
        row = await prisma.mediaUpload.create({
          data: {
            kind: 'VOICE',
            storageKey: key,
            mimeType: voice.mimeType,
            fileName: `${base}.ogg`,
            size: voice.size,
            seconds: voice.seconds,
            waveform: voice.waveform,
            sha256: voice.sha256,
          },
        });
      }
      await audit(prisma, req, {
        action: 'media.uploaded',
        actorId: req.auth!.user.id,
        entityType: 'media',
        entityId: row.id,
        details: { kind: row.kind, size: row.size, seconds: row.seconds },
      });
      req.log.info({ mediaId: row.id, kind: row.kind, size: row.size }, 'mídia processada');
      reply.code(201);
      return { media: toMediaUploadDTO(row) };
    } catch (err) {
      if (err instanceof MediaError) {
        req.log.warn({ code: err.code, kind }, 'mídia recusada');
        throw new AppError(STATUS[err.code], `MEDIA_${err.code}`, err.message);
      }
      throw err;
    }
  });

  /** Pré-visualização/pré-escuta de uma mídia ainda não enviada. */
  app.get('/media/:id/file', auth, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const u = await prisma.mediaUpload.findUnique({ where: { id } });
    if (!u) throw Errors.notFound('Mídia não encontrada.');
    const store = storage();
    if (!(await store.exists(u.storageKey)))
      throw Errors.notFound('Esta mídia não está mais disponível.');
    reply
      .header('content-type', u.kind === 'VOICE' ? 'audio/ogg' : u.mimeType)
      .header('cache-control', 'private, max-age=3600')
      .header('content-security-policy', "default-src 'none'; sandbox");
    return reply.send(await store.get(u.storageKey));
  });

  /** Remove um rascunho ainda não usado (mídia já enviada ou em campanha não é apagada). */
  app.delete('/media/:id', auth, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const u = await prisma.mediaUpload.findUnique({
      where: { id },
      include: { _count: { select: { campaigns: true } } },
    });
    if (!u) throw Errors.notFound('Mídia não encontrada.');
    if (u.consumedAt || u._count.campaigns > 0) {
      reply.code(204);
      return;
    }
    await prisma.mediaUpload.delete({ where: { id } });
    await storage()
      .delete(u.storageKey)
      .catch(() => undefined);
    reply.code(204);
  });
}
