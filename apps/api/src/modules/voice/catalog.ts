import type { FastifyInstance } from 'fastify';
import { DEFAULT_TTS_MODEL, SUGGESTED_CLONE_MODEL, type SpeechModel } from '@multizap/ai';
import { AppError } from '../../lib/errors';
import { loadOpenRouterClient, publicOpenRouterClient } from '../ai/client';

const CACHE_KEY = 'multizap:voice:speech-models';
const DEFAULTS_KEY = 'voice_lab_defaults';

export interface VoiceDefaults {
  tts: string | null;
  clone: string | null;
}

/** Catálogo de modelos de fala (cache de 1 h). O catálogo é público; a chave só é usada para gerar. */
export async function getSpeechModels(app: FastifyInstance): Promise<SpeechModel[]> {
  const cached = app.redis ? await app.redis.get(CACHE_KEY).catch(() => null) : null;
  if (cached) return JSON.parse(cached) as SpeechModel[];
  let client = publicOpenRouterClient(app);
  try {
    client = await loadOpenRouterClient(app);
  } catch {
    /* sem chave: o catálogo público basta */
  }
  const models = await client.speechModels();
  if (app.redis)
    await app.redis.set(CACHE_KEY, JSON.stringify(models), 'EX', 3600).catch(() => undefined);
  return models;
}

export async function clearSpeechModelsCache(app: FastifyInstance): Promise<void> {
  if (app.redis) await app.redis.del(CACHE_KEY).catch(() => undefined);
}

export async function getSpeechModel(app: FastifyInstance, id: string): Promise<SpeechModel> {
  const models = await getSpeechModels(app);
  const m = models.find((x) => x.id === id);
  if (!m)
    throw new AppError(
      400,
      'MODEL_NOT_FOUND',
      'Este modelo de fala não está no catálogo da OpenRouter.',
    );
  return m;
}

/** Padrões configurados; sem configuração, usa o modelo inicial (se existir no catálogo). */
export async function getVoiceDefaults(
  app: FastifyInstance,
  models?: SpeechModel[],
): Promise<VoiceDefaults> {
  const row = await app.prisma.systemSetting.findUnique({ where: { key: DEFAULTS_KEY } });
  const saved = (row?.value ?? {}) as Partial<VoiceDefaults>;
  const list = models ?? (await getSpeechModels(app).catch(() => []));
  const has = (id: string | null | undefined) => !!id && list.some((m) => m.id === id);
  return {
    tts: has(saved.tts) ? saved.tts! : has(DEFAULT_TTS_MODEL) ? DEFAULT_TTS_MODEL : null,
    clone: has(saved.clone)
      ? saved.clone!
      : list.find((m) => m.id === SUGGESTED_CLONE_MODEL)?.cloning.supported
        ? SUGGESTED_CLONE_MODEL
        : null,
  };
}

export async function saveVoiceDefaults(app: FastifyInstance, d: VoiceDefaults): Promise<void> {
  await app.prisma.systemSetting.upsert({
    where: { key: DEFAULTS_KEY },
    create: { key: DEFAULTS_KEY, value: { ...d } },
    update: { value: { ...d } },
  });
}
