import { randomUUID } from 'node:crypto';
import type { PrismaClient, Prisma } from '@multizap/database';
import {
  OpenRouterClient,
  OpenRouterError,
  buildInstructions,
  pcmSampleRate,
  pickSpeechFormat,
  splitPauses,
  suspiciousSpeechLength,
  type SpeechModel,
} from '@multizap/ai';
import {
  MediaError,
  assembleSpeech,
  combineReferences,
  planReferences,
  type SpeechPart,
} from '@multizap/media';
import { AI_KEY_AAD, DEFAULT_REFERENCE_MAX_SECONDS } from '@multizap/shared';
import type { CredentialCipher } from '@multizap/shared/crypto';
import { streamToBuffer, type StorageDriver } from '@multizap/storage';

type Log = (msg: string, extra?: Record<string, unknown>) => void;

const MAX_SEGMENTS = 25;
const OPENROUTER_MESSAGE: Record<string, string> = {
  INVALID_KEY: 'A chave da OpenRouter foi recusada. Confira em Configurações.',
  NO_CREDITS: 'Sem créditos na OpenRouter. Adicione créditos e tente de novo.',
  RATE_LIMIT: 'A OpenRouter limitou as chamadas. Aguarde um instante e tente de novo.',
  MODEL_UNAVAILABLE: 'O modelo de fala não está disponível. Escolha outro.',
  TIMEOUT: 'O modelo demorou demais para responder. Tente de novo.',
};

export class VoiceError extends Error {}

export interface VoiceGeneratorDeps {
  prisma: PrismaClient;
  storage: StorageDriver;
  cipher: CredentialCipher | null;
  fetchImpl?: typeof fetch;
  appUrl?: string;
  log?: Log;
  /** Espera entre as consultas de custo (testes usam 0). */
  costRetryMs?: number;
}

export interface SynthesisInput {
  profile: {
    id: string;
    kind: 'PRESET' | 'CLONE';
    modelId: string;
    presetVoice: string | null;
    settings: unknown;
    references: { id: string; storageKey: string; transcript: string | null; seconds: number }[];
  };
  model: SpeechModel;
  defaultVoice?: string | null;
  defaultInstructions?: string | null;
  /** Tempo máximo (s) de gravações juntadas na referência (ajuste do modelo). */
  referenceSeconds?: number | null;
  text: string;
  style?: string | null;
  instructions?: string | null;
  speed?: number | null;
}

export interface SynthesisResult {
  wav: Buffer;
  generationIds: string[];
  instructionsUsed: string | null;
  latencyMs: number;
}

/**
 * Laboratório de Vozes: gera a fala de um perfil (voz pronta ou clonada por referências), troca
 * as marcações de pausa por silêncio real e guarda o resultado no bucket. Reaproveitado pelo
 * atendimento dos agentes (resposta em áudio) sem nova clonagem: só a geração necessária.
 */
export class VoiceGenerator {
  private readonly log: Log;
  constructor(private readonly d: VoiceGeneratorDeps) {
    this.log = d.log ?? (() => undefined);
  }

  async client(): Promise<OpenRouterClient> {
    const cred = await this.d.prisma.aiCredential.findUnique({ where: { provider: 'openrouter' } });
    if (!cred) throw new VoiceError('Configure a chave da OpenRouter em Configurações.');
    if (!this.d.cipher)
      throw new VoiceError(
        'O worker não tem CREDENTIALS_MASTER_KEY para ler a chave da OpenRouter.',
      );
    let apiKey: string;
    try {
      apiKey = this.d.cipher.decrypt(Buffer.from(cred.keyEnc), AI_KEY_AAD).toString('utf8');
    } catch {
      throw new VoiceError(
        'A chave salva não pôde ser lida. Salve a chave da OpenRouter novamente.',
      );
    }
    return new OpenRouterClient({ apiKey, fetchImpl: this.d.fetchImpl, appUrl: this.d.appUrl });
  }

  /** Fala completa: um pedido por trecho e silêncio real nas pausas. */
  async synthesize(client: OpenRouterClient, i: SynthesisInput): Promise<SynthesisResult> {
    const started = Date.now();
    const cfg = (i.profile.settings ?? {}) as {
      style?: string;
      instructions?: string;
      speed?: number;
      accent?: string;
    };
    const segments = splitPauses(i.text);
    if (!segments.some((s) => s.type === 'speech'))
      throw new VoiceError('O texto não tem nada para falar (só pausas).');
    if (segments.length > MAX_SEGMENTS)
      throw new VoiceError(`Texto com pausas demais (máximo ${MAX_SEGMENTS} trechos).`);

    const model = i.model;
    const format = pickSpeechFormat(model);
    const instructions = buildInstructions(model, {
      style: i.style ?? cfg.style ?? null,
      accent: cfg.accent ?? null,
      custom: [i.defaultInstructions, cfg.instructions, i.instructions].filter(Boolean).join(' '),
    });
    const wantedSpeed = i.speed ?? cfg.speed ?? undefined;
    const speed =
      wantedSpeed && model.speed
        ? Math.min(model.speed.max, Math.max(model.speed.min, wantedSpeed))
        : undefined;

    // Clonagem: referências em base64 e SEM voz (a gravação é a voz).
    let references: { base64: string; mimeType: string; transcript: string | null }[] | undefined;
    let voice: string | null = null;
    if (i.profile.kind === 'CLONE') {
      if (!model.cloning.supported)
        throw new VoiceError('O modelo deste perfil não aceita clonagem por referência.');
      if (!i.profile.references.length)
        throw new VoiceError('A voz não tem gravações de referência.');
      // Todas as gravações da voz viram UMA referência (na ordem, até o tempo configurado e o limite
      // de tamanho da OpenRouter), no formato que o provedor aceita: WAV mono.
      const plan = planReferences(
        i.profile.references,
        i.referenceSeconds ?? DEFAULT_REFERENCE_MAX_SECONDS,
      );
      const wavs: Buffer[] = [];
      for (const r of i.profile.references) {
        try {
          wavs.push(await streamToBuffer(await this.d.storage.get(r.storageKey)));
        } catch {
          throw new VoiceError(
            'Uma gravação de referência não está mais disponível. Adicione-a novamente.',
          );
        }
      }
      const combined = combineReferences(wavs, plan.items);
      const used = i.profile.references.filter((_, n) => plan.items[n]!.use !== 'unused');
      // Alguns provedores usam a transcrição: só vale se todas as gravações usadas tiverem uma.
      const transcript = used.every((r) => r.transcript)
        ? used.map((r) => r.transcript).join(' ')
        : null;
      references = [{ base64: combined.toString('base64'), mimeType: 'audio/wav', transcript }];
    } else {
      voice =
        i.profile.presetVoice ??
        i.defaultVoice ??
        (model.voicesPublished ? (model.voices[0] ?? null) : null);
    }

    const parts: SpeechPart[] = [];
    const generationIds: string[] = [];
    for (const seg of segments) {
      if (seg.type === 'pause') {
        parts.push({ type: 'pause', seconds: seg.seconds });
        continue;
      }
      const r = await client.speech({
        model: model.id,
        input: seg.text,
        format,
        ...(voice && { voice }),
        ...(instructions && { instructions }),
        ...(speed !== undefined && { speed }),
        ...(references && { references }),
      });
      if (r.generationId) generationIds.push(r.generationId);
      parts.push({
        type: 'audio',
        data: r.audio,
        ...(format === 'pcm' && { sampleRate: pcmSampleRate(model.id) }),
      });
    }
    const wav = await assembleSpeech(parts);
    const seconds = (wav.length - 44) / 2 / 24000;
    const check = suspiciousSpeechLength(i.text, seconds);
    if (check.suspicious)
      throw new VoiceError(
        `O modelo gerou ${Math.round(seconds)} s de áudio para um texto de ~${check.expected} s: provavelmente enrolou. Reduza o tempo da referência (10 a 30 s costuma ser o ideal) ou use outras gravações e tente de novo.`,
      );
    return { wav, generationIds, instructionsUsed: instructions, latencyMs: Date.now() - started };
  }

  /** Custo real das gerações (total_cost). Nulo se a OpenRouter ainda não informou. */
  async confirmCost(client: OpenRouterClient, ids: string[]): Promise<number | null> {
    if (!ids.length) return null;
    let total = 0;
    for (const id of ids) {
      let cost: number | null = null;
      for (let attempt = 0; attempt < 3 && cost === null; attempt++) {
        if (attempt && (this.d.costRetryMs ?? 1500) > 0)
          await new Promise((r) => setTimeout(r, this.d.costRetryMs ?? 1500));
        cost = await client.generationCost(id).catch(() => null);
      }
      if (cost === null) return null;
      total += cost;
    }
    return total;
  }

  private async event(generationId: string, type: string, details: Prisma.InputJsonValue = {}) {
    await this.d.prisma.voiceGenerationEvent
      .create({ data: { generationId, type, details } })
      .catch(() => undefined);
  }

  private failureMessage(err: unknown): string {
    if (err instanceof OpenRouterError) return OPENROUTER_MESSAGE[err.code] ?? err.message;
    if (err instanceof VoiceError) return err.message;
    if (err instanceof MediaError) return `Falha ao processar o áudio: ${err.message}`;
    return 'Falha inesperada ao gerar o áudio. Tente de novo.';
  }

  /** Processa uma geração da fila. Idempotente: só quem reserva (QUEUED → PROCESSING) executa. */
  async process(generationId: string): Promise<void> {
    const claimed = await this.d.prisma.voiceGeneration.updateMany({
      where: { id: generationId, status: 'QUEUED' },
      data: { status: 'PROCESSING', attempts: { increment: 1 }, error: null },
    });
    if (claimed.count !== 1) return;
    await this.event(generationId, 'STARTED');
    const g = await this.d.prisma.voiceGeneration.findUniqueOrThrow({
      where: { id: generationId },
      include: { profile: { include: { references: { orderBy: { position: 'asc' } } } } },
    });
    let storedKey: string | null = null;
    try {
      if (!g.profile) throw new VoiceError('A voz desta geração foi excluída.');
      const setting = await this.d.prisma.voiceModelSetting.findUnique({
        where: { modelId: g.modelId },
      });
      if (setting && !setting.enabled)
        throw new VoiceError('O modelo foi desativado nas configurações.');
      const client = await this.client();
      const model = (await client.speechModels()).find((m) => m.id === g.modelId);
      if (!model) throw new VoiceError('O modelo não está mais no catálogo da OpenRouter.');
      const opts = (g.options ?? {}) as { style?: string; speed?: number; custom?: string };
      const out = await this.synthesize(client, {
        profile: g.profile,
        model,
        defaultVoice: setting?.defaultVoice,
        defaultInstructions: setting?.defaultInstructions,
        referenceSeconds: setting?.maxReferenceSeconds,
        text: g.text ?? '',
        style: opts.style,
        instructions: g.instructions ?? opts.custom ?? null,
        speed: opts.speed,
      });
      storedKey = `voices/gen/${g.id}.wav`;
      await this.d.storage.put(storedKey, out.wav, { contentType: 'audio/wav' });
      const cost = await this.confirmCost(client, out.generationIds);
      await this.d.prisma.voiceGeneration.update({
        where: { id: g.id },
        data: {
          status: 'DONE',
          storageKey: storedKey,
          mimeType: 'audio/wav',
          format: 'wav',
          size: out.wav.length,
          seconds: Math.max(1, Math.round((out.wav.length - 44) / 2 / 24000)),
          providerGenerationId: out.generationIds[0] ?? null,
          options: {
            ...((g.options ?? {}) as object),
            generationIds: out.generationIds,
            instructionsUsed: out.instructionsUsed,
          },
          costUsd: cost,
          costConfirmed: cost !== null,
          latencyMs: out.latencyMs,
          completedAt: new Date(),
          error: null,
        },
      });
      await this.event(g.id, 'DONE', { generationIds: out.generationIds, costUsd: cost });
    } catch (err) {
      const message = this.failureMessage(err);
      if (storedKey) await this.d.storage.delete(storedKey).catch(() => undefined);
      await this.d.prisma.voiceGeneration.update({
        where: { id: generationId },
        data: { status: 'FAILED', error: message, completedAt: new Date() },
      });
      await this.event(generationId, 'FAILED', {
        message,
        code: err instanceof OpenRouterError ? err.code : null,
        id: randomUUID(),
      });
      this.log('Geração de voz falhou', {
        generationId,
        code: err instanceof OpenRouterError ? err.code : 'ERROR',
      });
    }
  }
}
