import type { Prisma, VoiceModelSetting } from '@multizap/database';
import type { SpeechModel } from '@multizap/ai';
import { planReferences } from '@multizap/media';
import {
  DEFAULT_REFERENCE_MAX_SECONDS,
  type SpeechModelDTO,
  type VoiceGenerationDTO,
  type VoiceProfileDTO,
  type VoiceProfileStatus,
} from '@multizap/shared';

export const profileInclude = {
  references: { orderBy: { position: 'asc' } },
  _count: { select: { generations: true, agents: true } },
} satisfies Prisma.VoiceProfileInclude;
export type ProfileRow = Prisma.VoiceProfileGetPayload<{ include: typeof profileInclude }>;

export function toSpeechModelDTO(m: SpeechModel, s?: VoiceModelSetting | null): SpeechModelDTO {
  return {
    ...m,
    enabled: s?.enabled ?? true,
    maxReferenceSeconds: s?.maxReferenceSeconds ?? null,
    defaultVoice: s?.defaultVoice ?? null,
    defaultInstructions: s?.defaultInstructions ?? null,
  };
}

export const referenceLimitSeconds = (s?: VoiceModelSetting | null) =>
  s?.maxReferenceSeconds ?? DEFAULT_REFERENCE_MAX_SECONDS;

/** Disponibilidade real do perfil, conforme o catálogo atual e os ajustes do modelo. */
export function profileStatus(
  p: Pick<ProfileRow, 'kind'> & { references: unknown[] },
  model: SpeechModel | undefined,
  setting: VoiceModelSetting | null | undefined,
): { status: VoiceProfileStatus; reason: string | null } {
  if (!model) return { status: 'UNKNOWN', reason: 'Modelo fora do catálogo no momento.' };
  if (setting && !setting.enabled)
    return { status: 'MODEL_UNAVAILABLE', reason: 'O modelo foi desativado nas configurações.' };
  if (p.kind === 'CLONE') {
    if (!model.cloning.supported)
      return {
        status: 'MODEL_UNAVAILABLE',
        reason: 'O modelo não aceita clonagem por referência.',
      };
    if (!p.references.length)
      return { status: 'NEEDS_REFERENCE', reason: 'Adicione ao menos uma gravação de referência.' };
  }
  return { status: 'READY', reason: null };
}

export function toProfileDTO(
  p: ProfileRow,
  model: SpeechModel | undefined,
  setting: VoiceModelSetting | null | undefined,
): VoiceProfileDTO {
  const st = profileStatus(p, model, setting);
  const plan = planReferences(p.references, referenceLimitSeconds(setting));
  const cfg = (p.settings ?? {}) as {
    style?: string;
    instructions?: string;
    speed?: number;
    accent?: string;
  };
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    kind: p.kind,
    modelId: p.modelId,
    modelName: model?.name ?? null,
    presetVoice: p.presetVoice,
    style: cfg.style ?? null,
    instructions: cfg.instructions ?? null,
    speed: cfg.speed ?? null,
    accent: (cfg.accent as VoiceProfileDTO['accent']) ?? 'pt-BR',
    voiceOwner: p.voiceOwner,
    authorizedAt: p.authorizedAt?.toISOString() ?? null,
    status: st.status,
    statusReason: st.reason,
    references: p.references.map((r, i) => ({
      id: r.id,
      originalName: r.originalName,
      seconds: r.seconds,
      size: r.size,
      transcript: r.transcript,
      position: r.position,
      createdAt: r.createdAt.toISOString(),
      use: plan.items[i]!.use,
      usedSeconds: plan.items[i]!.seconds,
    })),
    maxReferences: model?.cloning.maxReferences ?? 0,
    maxReferenceSeconds: plan.budgetSeconds,
    usedReferenceSeconds: plan.usedSeconds,
    totalReferenceSeconds: p.references.reduce((n, r) => n + r.seconds, 0),
    generationCount: p._count.generations,
    agentCount: p._count.agents,
    createdAt: p.createdAt.toISOString(),
  };
}

export type GenerationRow = Prisma.VoiceGenerationGetPayload<{
  include: { profile: { select: { name: true } } };
}>;

export function toGenerationDTO(g: GenerationRow): VoiceGenerationDTO {
  return {
    id: g.id,
    name: g.name,
    profileId: g.profileId,
    profileName: g.profile?.name ?? null,
    modelId: g.modelId,
    mode: g.mode,
    status: g.status,
    text: g.text,
    instructions: g.instructions,
    source: g.source,
    format: g.format,
    seconds: g.seconds,
    size: g.size,
    error: g.error,
    attempts: g.attempts,
    costUsd: g.costUsd === null ? null : Number(g.costUsd),
    costConfirmed: g.costConfirmed,
    inputChars: g.inputChars,
    createdAt: g.createdAt.toISOString(),
    completedAt: g.completedAt?.toISOString() ?? null,
  };
}
