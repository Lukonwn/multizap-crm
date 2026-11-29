import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '@multizap/database';
import { ACCENTS, STYLE_PRESETS, type SpeechModel } from '@multizap/ai';
import {
  EXPORT_MIME,
  MediaError,
  convertToVoiceNote,
  exportAudio,
  normalizeReference,
  safeFileName,
} from '@multizap/media';
import {
  MAX_REFERENCE_BYTES,
  MAX_REFERENCE_FILES,
  MAX_REFERENCE_FILE_SECONDS,
  VOICE_AUTHORIZATION_TEXT,
  VOICE_EXPORT_FORMATS,
  voiceGenerateSchema,
  voiceProfileInputSchema,
  voiceProfileUpdateSchema,
  type VoiceModelsDTO,
} from '@multizap/shared';
import { streamToBuffer } from '@multizap/storage';
import { AppError, Errors } from '../../lib/errors';
import { parse } from '../../lib/validate';
import { audit } from '../audit/service';
import { loadOpenRouterClient, openRouterFailure } from '../ai/client';
import {
  clearSpeechModelsCache,
  getSpeechModel,
  getSpeechModels,
  getVoiceDefaults,
  saveVoiceDefaults,
} from './catalog';
import { toMediaUploadDTO } from '../media/routes';
import { profileInclude, toGenerationDTO, toProfileDTO, toSpeechModelDTO } from './dto';

const idParams = z.object({ id: z.string().uuid('Identificador inválido.') });
const refParams = idParams.extend({ rid: z.string().uuid('Referência inválida.') });
const MEDIA_STATUS: Record<MediaError['code'], number> = {
  UNSUPPORTED_TYPE: 415,
  TOO_LARGE: 413,
  TOO_LONG: 422,
  CORRUPT: 422,
  CONVERSION_FAILED: 500,
  FFMPEG_UNAVAILABLE: 503,
  EMPTY: 400,
};
const CONVERSION_REASON =
  'A OpenRouter não oferece conversão de voz para voz (o áudio de entrada dos modelos serve só de referência da voz). Nenhum provedor de conversão está configurado.';

export async function voiceRoutes(app: FastifyInstance) {
  const { prisma } = app;
  const auth = { preHandler: app.requireAuth };
  const actor = (req: FastifyRequest) => req.auth!.user;
  const storage = () => {
    if (!app.storage)
      throw new AppError(503, 'STORAGE_UNAVAILABLE', 'Armazenamento de arquivos não configurado.');
    return app.storage;
  };
  const catalog = (): Promise<SpeechModel[]> => getSpeechModels(app).catch(openRouterFailure);

  const loadProfile = async (id: string) => {
    const p = await prisma.voiceProfile.findUnique({ where: { id }, include: profileInclude });
    if (!p) throw Errors.notFound('Voz não encontrada.');
    return p;
  };
  const settingOf = (modelId: string) =>
    prisma.voiceModelSetting.findUnique({ where: { modelId } });

  // ─── Modelos e padrões ───

  app.get('/voice/models', auth, async () => {
    const models = await catalog();
    const settings = await prisma.voiceModelSetting.findMany();
    const bySetting = new Map(settings.map((s) => [s.modelId, s]));
    const dto: VoiceModelsDTO = {
      models: models.map((m) => toSpeechModelDTO(m, bySetting.get(m.id))),
      defaults: await getVoiceDefaults(app, models),
      styles: STYLE_PRESETS.map(({ id, label }) => ({ id, label })),
      accents: ACCENTS.map(({ id, label }) => ({ id, label })),
      conversion: { available: false, reason: CONVERSION_REASON },
    };
    return dto;
  });

  app.post('/voice/models/refresh', auth, async () => {
    await clearSpeechModelsCache(app);
    return { count: (await catalog()).length };
  });

  app.put('/voice/defaults', auth, async (req) => {
    const body = parse(
      z.object({ tts: z.string().max(120).nullable(), clone: z.string().max(120).nullable() }),
      req.body,
    );
    const models = await catalog();
    if (body.tts && !models.some((m) => m.id === body.tts))
      throw new AppError(400, 'MODEL_NOT_FOUND', 'Modelo de texto para voz fora do catálogo.');
    if (body.clone && !models.find((m) => m.id === body.clone)?.cloning.supported)
      throw new AppError(
        400,
        'MODEL_CANNOT_CLONE',
        'Este modelo não aceita clonagem por referência.',
      );
    await saveVoiceDefaults(app, body);
    await audit(prisma, req, {
      action: 'voice.defaults_changed',
      actorId: actor(req).id,
      entityType: 'voice_settings',
      details: body,
    });
    return { defaults: await getVoiceDefaults(app, models) };
  });

  app.put('/voice/model-settings', auth, async (req) => {
    const body = parse(
      z.object({
        modelId: z.string().min(3).max(120),
        enabled: z.boolean().optional(),
        maxReferenceSeconds: z.number().int().min(5).max(300).nullable().optional(),
        defaultVoice: z.string().trim().max(120).nullable().optional(),
        defaultInstructions: z.string().trim().max(1000).nullable().optional(),
      }),
      req.body,
    );
    await getSpeechModel(app, body.modelId).catch(openRouterFailure);
    const { modelId, ...data } = body;
    const row = await prisma.voiceModelSetting.upsert({
      where: { modelId },
      create: { modelId, ...data },
      update: data,
    });
    await audit(prisma, req, {
      action: 'voice.model_setting',
      actorId: actor(req).id,
      entityType: 'voice_model',
      entityId: modelId,
      details: data as Prisma.InputJsonValue,
    });
    const model = await getSpeechModel(app, modelId);
    return { model: toSpeechModelDTO(model, row) };
  });

  // ─── Perfis de voz ───

  app.get('/voice/profiles', auth, async () => {
    const [rows, models, settings] = await Promise.all([
      prisma.voiceProfile.findMany({ include: profileInclude, orderBy: { createdAt: 'desc' } }),
      getSpeechModels(app).catch(() => [] as SpeechModel[]),
      prisma.voiceModelSetting.findMany(),
    ]);
    const bySetting = new Map(settings.map((s) => [s.modelId, s]));
    return {
      items: rows.map((p) =>
        toProfileDTO(
          p,
          models.find((m) => m.id === p.modelId),
          bySetting.get(p.modelId),
        ),
      ),
      authorizationText: VOICE_AUTHORIZATION_TEXT,
    };
  });

  const dtoOf = async (id: string) => {
    const p = await loadProfile(id);
    const models = await getSpeechModels(app).catch(() => [] as SpeechModel[]);
    return toProfileDTO(
      p,
      models.find((m) => m.id === p.modelId),
      await settingOf(p.modelId),
    );
  };

  app.get('/voice/profiles/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    return { profile: await dtoOf(id) };
  });

  app.post('/voice/profiles', auth, async (req, reply) => {
    const input = parse(voiceProfileInputSchema, req.body);
    const model = await getSpeechModel(app, input.modelId).catch(openRouterFailure);
    const setting = await settingOf(model.id);
    if (setting && !setting.enabled)
      throw new AppError(409, 'MODEL_DISABLED', 'Este modelo está desativado nas configurações.');
    if (input.kind === 'CLONE' && !model.cloning.supported)
      throw new AppError(
        400,
        'MODEL_CANNOT_CLONE',
        `O modelo ${model.name} não aceita clonagem por referência. Escolha um modelo compatível.`,
      );
    if (input.kind === 'PRESET') {
      if (
        model.voicesPublished &&
        (!input.presetVoice || !model.voices.includes(input.presetVoice))
      )
        throw new AppError(400, 'INVALID_VOICE', 'Escolha uma das vozes publicadas pelo modelo.');
    }
    const created = await prisma.voiceProfile.create({
      data: {
        name: input.name,
        description: input.description ?? null,
        kind: input.kind,
        modelId: model.id,
        presetVoice: input.kind === 'PRESET' ? (input.presetVoice ?? null) : null,
        settings: {
          ...(input.accent && { accent: input.accent }),
          ...(input.style && { style: input.style }),
          ...(input.instructions && { instructions: input.instructions }),
          ...(input.speed != null && { speed: input.speed }),
        },
        ...(input.kind === 'CLONE' && {
          voiceOwner: input.voiceOwner,
          authorizationText: VOICE_AUTHORIZATION_TEXT,
          authorizedAt: new Date(),
          authorizedByUserId: actor(req).id,
        }),
      },
    });
    await audit(prisma, req, {
      action: 'voice.profile_created',
      actorId: actor(req).id,
      entityType: 'voice_profile',
      entityId: created.id,
      details: { kind: input.kind, modelId: model.id, voiceOwner: input.voiceOwner ?? null },
    });
    reply.code(201);
    return { profile: await dtoOf(created.id) };
  });

  app.patch('/voice/profiles/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const p = await loadProfile(id);
    const b = parse(voiceProfileUpdateSchema, req.body);
    const cfg = { ...((p.settings ?? {}) as Record<string, unknown>) };
    for (const k of ['accent', 'style', 'instructions', 'speed'] as const) {
      if (b[k] === undefined) continue;
      if (b[k] === null || b[k] === '') delete cfg[k];
      else cfg[k] = b[k];
    }
    if (b.presetVoice !== undefined && p.kind === 'PRESET') {
      const model = await getSpeechModel(app, p.modelId).catch(openRouterFailure);
      if (model.voicesPublished && b.presetVoice && !model.voices.includes(b.presetVoice))
        throw new AppError(400, 'INVALID_VOICE', 'Escolha uma das vozes publicadas pelo modelo.');
    }
    await prisma.voiceProfile.update({
      where: { id },
      data: {
        ...(b.name !== undefined && { name: b.name }),
        ...(b.description !== undefined && { description: b.description || null }),
        ...(b.presetVoice !== undefined && p.kind === 'PRESET' && { presetVoice: b.presetVoice }),
        settings: cfg as Prisma.InputJsonValue,
      },
    });
    return { profile: await dtoOf(id) };
  });

  /** Duplica o perfil (inclui cópias das referências, que pertencem ao novo perfil). */
  app.post('/voice/profiles/:id/duplicate', auth, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const p = await loadProfile(id);
    const store = storage();
    const copy = await prisma.voiceProfile.create({
      data: {
        name: `${p.name} (cópia)`.slice(0, 80),
        description: p.description,
        kind: p.kind,
        modelId: p.modelId,
        presetVoice: p.presetVoice,
        settings: (p.settings ?? {}) as Prisma.InputJsonValue,
        voiceOwner: p.voiceOwner,
        authorizationText: p.authorizationText,
        authorizedAt: p.authorizedAt,
        authorizedByUserId: p.authorizedByUserId,
      },
    });
    for (const r of p.references) {
      const key = `voices/${copy.id}/${randomUUID()}.wav`;
      await store.put(key, await streamToBuffer(await store.get(r.storageKey)), {
        contentType: 'audio/wav',
      });
      await prisma.voiceReference.create({
        data: {
          profileId: copy.id,
          storageKey: key,
          originalName: r.originalName,
          mimeType: r.mimeType,
          seconds: r.seconds,
          size: r.size,
          sha256: r.sha256,
          transcript: r.transcript,
          position: r.position,
        },
      });
    }
    await audit(prisma, req, {
      action: 'voice.profile_duplicated',
      actorId: actor(req).id,
      entityType: 'voice_profile',
      entityId: copy.id,
      details: { from: id },
    });
    reply.code(201);
    return { profile: await dtoOf(copy.id) };
  });

  /**
   * Exclusão definitiva: apaga as referências do bucket e do banco. Os áudios já gerados ficam
   * na biblioteca (sem o vínculo), a menos que `generations=delete` seja informado.
   */
  app.delete('/voice/profiles/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const { generations } = parse(
      z.object({ generations: z.enum(['keep', 'delete']).default('keep') }),
      req.query,
    );
    const p = await loadProfile(id);
    const store = storage();
    for (const r of p.references) await store.delete(r.storageKey).catch(() => undefined);
    if (generations === 'delete') {
      const gens = await prisma.voiceGeneration.findMany({
        where: { profileId: id },
        select: { id: true, storageKey: true },
      });
      for (const g of gens)
        if (g.storageKey) await store.delete(g.storageKey).catch(() => undefined);
      await prisma.voiceGeneration.deleteMany({ where: { profileId: id } });
    }
    await prisma.voiceProfile.delete({ where: { id } });
    await audit(prisma, req, {
      action: 'voice.profile_deleted',
      actorId: actor(req).id,
      entityType: 'voice_profile',
      entityId: id,
      details: { references: p.references.length, generations },
    });
    return { ok: true };
  });

  // ─── Referências de áudio ───

  app.post('/voice/profiles/:id/references', auth, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const p = await loadProfile(id);
    if (p.kind !== 'CLONE')
      throw new AppError(400, 'NOT_CLONE', 'Só vozes clonadas usam gravações de referência.');
    const model = await getSpeechModel(app, p.modelId).catch(openRouterFailure);
    if (!model.cloning.supported)
      throw new AppError(
        400,
        'MODEL_CANNOT_CLONE',
        'O modelo deste perfil não aceita referências.',
      );
    const store = storage();
    const added: { key: string }[] = [];
    const warnings: Record<string, string[]> = {};
    const rejected: { name: string; error: string }[] = [];
    let position = p.references.reduce((m, r) => Math.max(m, r.position), -1) + 1;
    let count = p.references.length;
    const known = new Set(p.references.map((r) => r.sha256));

    const parts = req.parts({
      limits: { files: 10, fields: 10, parts: 20, fileSize: MAX_REFERENCE_BYTES },
    });
    for await (const part of parts) {
      if (part.type !== 'file') continue;
      const name = part.filename || 'referencia';
      let buf: Buffer;
      try {
        buf = await part.toBuffer();
      } catch {
        rejected.push({
          name,
          error: `Arquivo maior que ${Math.round(MAX_REFERENCE_BYTES / 1048576)} MB.`,
        });
        continue;
      }
      if (count >= MAX_REFERENCE_FILES) {
        rejected.push({ name, error: `Máximo de ${MAX_REFERENCE_FILES} gravações por voz.` });
        continue;
      }
      try {
        const ref = await normalizeReference(buf, {
          maxBytes: MAX_REFERENCE_BYTES,
          maxSeconds: MAX_REFERENCE_FILE_SECONDS,
        });
        if (known.has(ref.sha256)) {
          rejected.push({ name, error: 'Esta gravação já foi adicionada.' });
          continue;
        }
        const key = `voices/${id}/${randomUUID()}.wav`;
        await store.put(key, ref.wav, { contentType: 'audio/wav' });
        added.push({ key });
        const row = await prisma.voiceReference.create({
          data: {
            profileId: id,
            storageKey: key,
            originalName: name.slice(0, 200),
            mimeType: 'audio/wav',
            seconds: Math.round(ref.seconds),
            size: ref.size,
            sha256: ref.sha256,
            position: position++,
          },
        });
        known.add(ref.sha256);
        count++;
        if (ref.warnings.length) warnings[row.id] = ref.warnings;
      } catch (err) {
        if (err instanceof MediaError) {
          rejected.push({ name, error: err.message });
          if (err.code === 'FFMPEG_UNAVAILABLE')
            throw new AppError(503, 'MEDIA_FFMPEG_UNAVAILABLE', err.message);
          continue;
        }
        throw err;
      }
    }
    await audit(prisma, req, {
      action: 'voice.references_added',
      actorId: actor(req).id,
      entityType: 'voice_profile',
      entityId: id,
      details: { added: added.length, rejected: rejected.length },
    });
    reply.code(added.length ? 201 : 400);
    return { profile: await dtoOf(id), rejected, warnings };
  });

  app.patch('/voice/profiles/:id/references/:rid', auth, async (req) => {
    const { id, rid } = parse(refParams, req.params);
    const { transcript } = parse(
      z.object({ transcript: z.string().trim().max(2000).nullable() }),
      req.body,
    );
    const r = await prisma.voiceReference.findFirst({ where: { id: rid, profileId: id } });
    if (!r) throw Errors.notFound('Referência não encontrada.');
    await prisma.voiceReference.update({
      where: { id: rid },
      data: { transcript: transcript || null },
    });
    return { profile: await dtoOf(id) };
  });

  app.delete('/voice/profiles/:id/references/:rid', auth, async (req) => {
    const { id, rid } = parse(refParams, req.params);
    const r = await prisma.voiceReference.findFirst({ where: { id: rid, profileId: id } });
    if (!r) throw Errors.notFound('Referência não encontrada.');
    await prisma.voiceReference.delete({ where: { id: rid } });
    await storage()
      .delete(r.storageKey)
      .catch(() => undefined);
    await audit(prisma, req, {
      action: 'voice.reference_deleted',
      actorId: actor(req).id,
      entityType: 'voice_profile',
      entityId: id,
    });
    return { profile: await dtoOf(id) };
  });

  /** Reprodução da referência (somente administradores autenticados). */
  app.get('/voice/references/:id/file', auth, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const r = await prisma.voiceReference.findUnique({ where: { id } });
    if (!r) throw Errors.notFound('Referência não encontrada.');
    const store = storage();
    if (!(await store.exists(r.storageKey)))
      throw new AppError(410, 'MEDIA_GONE', 'Esta gravação não está mais disponível.');
    reply
      .header('content-type', 'audio/wav')
      .header('cache-control', 'private, no-store')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox");
    return reply.send(await store.get(r.storageKey));
  });

  // ─── Geração de áudio ───

  const GEN_INCLUDE = { profile: { select: { name: true } } } as const;
  const SAMPLE_TEXT = 'Oi, tudo bem? Essa é uma amostra da minha voz. Espero que você goste, viu?';

  const enqueue = async (generationId: string, attempt = 0) => {
    if (!app.voiceQueue)
      throw new AppError(503, 'QUEUE_UNAVAILABLE', 'A fila de geração de áudio está indisponível.');
    await app.voiceQueue.add(generationId, attempt);
  };

  /** Cria o pedido de geração (na fila). Repetir o mesmo pedido em poucos segundos não duplica. */
  const createGeneration = async (
    req: FastifyRequest,
    b: {
      profileId: string;
      text: string;
      name?: string;
      style?: string | null;
      instructions?: string | null;
      speed?: number | null;
    },
    source = 'lab',
  ) => {
    const p = await loadProfile(b.profileId);
    const model = await getSpeechModel(app, p.modelId).catch(openRouterFailure);
    const setting = await settingOf(p.modelId);
    const status = toProfileDTO(p, model, setting);
    if (status.status !== 'READY')
      throw new AppError(
        409,
        'VOICE_NOT_READY',
        status.statusReason ?? 'Esta voz não está disponível.',
      );
    const options = {
      ...(b.style && { style: b.style }),
      ...(b.speed != null && { speed: b.speed }),
    };
    const since = new Date(Date.now() - 10_000);
    const dup = await prisma.voiceGeneration.findFirst({
      where: {
        profileId: p.id,
        text: b.text,
        instructions: b.instructions || null,
        source,
        status: { in: ['QUEUED', 'PROCESSING', 'DONE'] },
        createdAt: { gte: since },
      },
      include: GEN_INCLUDE,
    });
    if (dup) return { row: dup, duplicate: true };
    const row = await prisma.voiceGeneration.create({
      data: {
        profileId: p.id,
        name: (b.name || `${p.name} — ${b.text.slice(0, 40)}`).slice(0, 120),
        modelId: p.modelId,
        text: b.text,
        instructions: b.instructions || null,
        options,
        source,
        inputChars: b.text.length,
        events: { create: { type: 'QUEUED', details: { by: actor(req).id } } },
      },
      include: GEN_INCLUDE,
    });
    await enqueue(row.id).catch(async (err) => {
      await prisma.voiceGeneration.update({
        where: { id: row.id },
        data: { status: 'FAILED', error: 'Fila indisponível.' },
      });
      throw err;
    });
    await audit(prisma, req, {
      action: 'voice.generation_requested',
      actorId: actor(req).id,
      entityType: 'voice_generation',
      entityId: row.id,
      details: { profileId: p.id, chars: b.text.length },
    });
    return { row, duplicate: false };
  };

  app.post('/voice/generate', auth, async (req, reply) => {
    const b = parse(voiceGenerateSchema, req.body);
    const { row, duplicate } = await createGeneration(req, b);
    reply.code(duplicate ? 200 : 202);
    return { generation: toGenerationDTO(row), duplicate };
  });

  app.post('/voice/profiles/:id/test', auth, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const { row } = await createGeneration(
      req,
      { profileId: id, text: SAMPLE_TEXT, name: 'Amostra' },
      'sample',
    );
    reply.code(202);
    return { generation: toGenerationDTO(row) };
  });

  app.get('/voice/generations', auth, async (req) => {
    const q = parse(
      z.object({
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(20),
        profileId: z.string().uuid().optional(),
        status: z.enum(['QUEUED', 'PROCESSING', 'DONE', 'FAILED']).optional(),
        source: z.enum(['lab', 'agent', 'sample']).optional(),
        q: z.string().trim().max(100).optional(),
      }),
      req.query,
    );
    const where: Prisma.VoiceGenerationWhereInput = {
      ...(q.profileId && { profileId: q.profileId }),
      ...(q.status && { status: q.status }),
      ...(q.source && { source: q.source }),
      ...(q.q && {
        OR: [
          { name: { contains: q.q, mode: 'insensitive' } },
          { text: { contains: q.q, mode: 'insensitive' } },
        ],
      }),
    };
    const [items, total] = await Promise.all([
      prisma.voiceGeneration.findMany({
        where,
        include: GEN_INCLUDE,
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      prisma.voiceGeneration.count({ where }),
    ]);
    return { items: items.map(toGenerationDTO), total, page: q.page, pageSize: q.pageSize };
  });

  const loadGeneration = async (id: string) => {
    const g = await prisma.voiceGeneration.findUnique({ where: { id }, include: GEN_INCLUDE });
    if (!g) throw Errors.notFound('Áudio não encontrado.');
    return g;
  };

  app.get('/voice/generations/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const g = await loadGeneration(id);
    const events = await prisma.voiceGenerationEvent.findMany({
      where: { generationId: id },
      orderBy: { createdAt: 'asc' },
    });
    return {
      generation: toGenerationDTO(g),
      events: events.map((e) => ({
        id: e.id,
        type: e.type,
        details: e.details,
        createdAt: e.createdAt.toISOString(),
      })),
    };
  });

  app.post('/voice/generations/:id/retry', auth, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const g = await loadGeneration(id);
    const claimed = await prisma.voiceGeneration.updateMany({
      where: { id, status: 'FAILED' },
      data: { status: 'QUEUED', error: null, completedAt: null },
    });
    if (claimed.count !== 1)
      throw new AppError(409, 'NOT_FAILED', 'Só gerações com erro podem ser tentadas de novo.');
    await prisma.voiceGenerationEvent.create({ data: { generationId: id, type: 'RETRY' } });
    await enqueue(id, g.attempts);
    reply.code(202);
    return { generation: toGenerationDTO(await loadGeneration(id)) };
  });

  app.patch('/voice/generations/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(120) }), req.body);
    await loadGeneration(id);
    await prisma.voiceGeneration.update({ where: { id }, data: { name } });
    return { generation: toGenerationDTO(await loadGeneration(id)) };
  });

  app.delete('/voice/generations/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const g = await loadGeneration(id);
    if (g.status === 'PROCESSING')
      throw new AppError(409, 'BUSY', 'O áudio está sendo gerado. Aguarde terminar.');
    if (g.storageKey)
      await storage()
        .delete(g.storageKey)
        .catch(() => undefined);
    await prisma.voiceGeneration.delete({ where: { id } });
    await audit(prisma, req, {
      action: 'voice.generation_deleted',
      actorId: actor(req).id,
      entityType: 'voice_generation',
      entityId: id,
    });
    return { ok: true };
  });

  /** Reproduz/baixa o áudio no formato pedido (a conversão é real, nunca troca de extensão). */
  app.get('/voice/generations/:id/file', auth, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const { format, download } = parse(
      z.object({
        format: z.enum(VOICE_EXPORT_FORMATS).default('mp3'),
        download: z.enum(['1']).optional(),
      }),
      req.query,
    );
    const g = await loadGeneration(id);
    if (g.status !== 'DONE' || !g.storageKey)
      throw new AppError(409, 'NOT_READY', 'O áudio ainda não está pronto.');
    const store = storage();
    if (!(await store.exists(g.storageKey)))
      throw new AppError(410, 'MEDIA_GONE', 'Este áudio não está mais disponível.');
    const wav = await streamToBuffer(await store.get(g.storageKey));
    let out: Buffer;
    try {
      out = await exportAudio(wav, format);
    } catch (err) {
      if (err instanceof MediaError)
        throw new AppError(MEDIA_STATUS[err.code], `MEDIA_${err.code}`, err.message);
      throw err;
    }
    reply
      .header('content-type', EXPORT_MIME[format])
      .header('cache-control', 'private, max-age=3600')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox");
    if (download) {
      const base = safeFileName(g.name, 'audio').replace(/\.[^.]+$/, '') || 'audio';
      reply.header(
        'content-disposition',
        `attachment; filename="${base.replace(/[^\x20-\x7e]/g, '_')}.${format}"; filename*=UTF-8''${encodeURIComponent(`${base}.${format}`)}`,
      );
    }
    return reply.send(out);
  });

  /**
   * Prepara o áudio gerado para envio pelo WhatsApp: mensagem de voz OGG/Opus real, como mídia
   * pronta (a mesma usada na Central e nas campanhas, com a mesma proteção contra reenvio).
   */
  app.post('/voice/generations/:id/media', auth, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const g = await loadGeneration(id);
    if (g.status !== 'DONE' || !g.storageKey)
      throw new AppError(409, 'NOT_READY', 'O áudio ainda não está pronto.');
    const store = storage();
    if (!(await store.exists(g.storageKey)))
      throw new AppError(410, 'MEDIA_GONE', 'Este áudio não está mais disponível.');
    // Reaproveita a mídia preparada que ainda não foi usada.
    if (g.mediaUploadId) {
      const prev = await prisma.mediaUpload.findUnique({ where: { id: g.mediaUploadId } });
      if (prev && !prev.consumedAt && (await store.exists(prev.storageKey))) {
        reply.code(200);
        return { media: toMediaUploadDTO(prev) };
      }
    }
    try {
      const wav = await streamToBuffer(await store.get(g.storageKey));
      const voice = await convertToVoiceNote(wav, {
        maxAudioBytes: Math.max(app.config.maxMediaAudioBytes, wav.length),
        maxAudioSeconds: app.config.maxMediaAudioSeconds,
      });
      const key = `media/out/${randomUUID()}.ogg`;
      await store.put(key, voice.buffer, { contentType: 'audio/ogg' });
      const row = await prisma.mediaUpload.create({
        data: {
          kind: 'VOICE',
          storageKey: key,
          mimeType: voice.mimeType,
          fileName: `${safeFileName(g.name, 'audio').replace(/\.[^.]+$/, '') || 'audio'}.ogg`,
          size: voice.size,
          seconds: voice.seconds,
          waveform: voice.waveform,
          sha256: voice.sha256,
        },
      });
      await prisma.voiceGeneration.update({ where: { id }, data: { mediaUploadId: row.id } });
      reply.code(201);
      return { media: toMediaUploadDTO(row) };
    } catch (err) {
      if (err instanceof MediaError)
        throw new AppError(MEDIA_STATUS[err.code], `MEDIA_${err.code}`, err.message);
      throw err;
    }
  });

  // ─── Consumo e custos ───

  const dayKey = (d: Date) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: app.config.reportsTimezone }).format(d);

  app.get('/voice/costs', auth, async (req) => {
    const { days } = parse(
      z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }),
      req.query,
    );
    const since = new Date(Date.now() - days * 86_400_000);
    const rows = await prisma.voiceGeneration.findMany({
      where: { createdAt: { gte: since } },
      include: { profile: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 5000,
    });
    const models = await getSpeechModels(app).catch(() => [] as SpeechModel[]);
    const nameOf = (id: string) => models.find((m) => m.id === id)?.name ?? id;
    type Agg = {
      generations: number;
      failed: number;
      chars: number;
      costUsd: number;
      unconfirmed: number;
    };
    const blank = (): Agg => ({ generations: 0, failed: 0, chars: 0, costUsd: 0, unconfirmed: 0 });
    const add = (a: Agg, g: (typeof rows)[number]) => {
      a.generations++;
      a.chars += g.inputChars;
      if (g.status === 'FAILED') a.failed++;
      if (g.status === 'DONE') {
        if (g.costConfirmed && g.costUsd !== null) a.costUsd += Number(g.costUsd);
        else a.unconfirmed++;
      }
    };
    const total = blank();
    const byModel = new Map<string, Agg>();
    const byVoice = new Map<string, Agg & { name: string }>();
    const byDay = new Map<string, Agg>();
    for (const g of rows) {
      add(total, g);
      const m = byModel.get(g.modelId) ?? blank();
      add(m, g);
      byModel.set(g.modelId, m);
      const vKey = g.profileId ?? 'deleted';
      const v = byVoice.get(vKey) ?? { ...blank(), name: g.profile?.name ?? 'Voz excluída' };
      add(v, g);
      byVoice.set(vKey, v);
      const dk = dayKey(g.createdAt);
      const d = byDay.get(dk) ?? blank();
      add(d, g);
      byDay.set(dk, d);
    }
    return {
      days,
      total,
      byModel: [...byModel]
        .map(([id, a]) => ({ modelId: id, modelName: nameOf(id), ...a }))
        .sort((a, b) => b.costUsd - a.costUsd),
      byVoice: [...byVoice]
        .map(([id, a]) => ({ profileId: id === 'deleted' ? null : id, ...a }))
        .sort((a, b) => b.costUsd - a.costUsd),
      byDay: [...byDay]
        .map(([date, a]) => ({ date, ...a }))
        .sort((a, b) => a.date.localeCompare(b.date)),
      failures: rows
        .filter((g) => g.status === 'FAILED')
        .slice(0, 20)
        .map((g) => ({
          id: g.id,
          name: g.name,
          modelId: g.modelId,
          error: g.error,
          createdAt: g.createdAt.toISOString(),
        })),
      requests: rows.slice(0, 50).map((g) => ({
        id: g.id,
        name: g.name,
        voice: g.profile?.name ?? null,
        modelId: g.modelId,
        status: g.status,
        source: g.source,
        chars: g.inputChars,
        costUsd: g.costUsd === null ? null : Number(g.costUsd),
        costConfirmed: g.costConfirmed,
        providerGenerationId: g.providerGenerationId,
        createdAt: g.createdAt.toISOString(),
      })),
      note: 'Só entra no custo o valor confirmado pela OpenRouter (total_cost). Gerações sem valor aparecem como “custo não informado”; nada é estimado.',
    };
  });

  /** Confirma na OpenRouter o custo das gerações recentes que ainda não o informaram. */
  app.post('/voice/costs/refresh', auth, async () => {
    const client = await loadOpenRouterClient(app).catch(openRouterFailure);
    const pending = await prisma.voiceGeneration.findMany({
      where: {
        status: 'DONE',
        costConfirmed: false,
        providerGenerationId: { not: null },
        createdAt: { gte: new Date(Date.now() - 7 * 86_400_000) },
      },
      take: 40,
      orderBy: { createdAt: 'desc' },
    });
    let confirmed = 0;
    for (const g of pending) {
      const ids = (
        (g.options as { generationIds?: string[] })?.generationIds ?? [g.providerGenerationId!]
      ).filter(Boolean);
      let total = 0;
      let ok = ids.length > 0;
      for (const id of ids) {
        const c = await client.generationCost(id).catch(() => null);
        if (c === null) {
          ok = false;
          break;
        }
        total += c;
      }
      if (ok) {
        await prisma.voiceGeneration.update({
          where: { id: g.id },
          data: { costUsd: total, costConfirmed: true },
        });
        confirmed++;
      }
    }
    return { checked: pending.length, confirmed };
  });

  // ─── Conversão de voz (adaptador independente; sem provedor ativo) ───

  app.post('/voice/conversions', auth, async () => {
    throw new AppError(501, 'VOICE_CONVERSION_UNAVAILABLE', CONVERSION_REASON);
  });
}
