import { z } from 'zod';

/** Declaração que o administrador confirma antes de cadastrar uma voz clonada. */
export const VOICE_AUTHORIZATION_TEXT =
  'Declaro que esta é a minha própria voz ou que tenho autorização expressa da pessoa cuja voz será reproduzida, e que não usarei este perfil para fraude, falsificação de identidade ou representação enganosa.';

export const VOICE_STYLE_IDS = [
  'natural',
  'acolhedora',
  'descontraida',
  'seria',
  'animada',
  'emocionada',
  'confiante',
  'sussurrada',
  'calma',
  'comercial',
] as const;

/**
 * Tempo padrão (s) de gravações juntado na referência enviada ao modelo. A OpenRouter limita o
 * tamanho (15 MiB), não a duração; referências longas demais fazem alguns modelos "enrolarem".
 * Por isso o padrão é curto (10 a 30 s costuma ser o ideal) e ajustável por modelo.
 */
export const DEFAULT_REFERENCE_MAX_SECONDS = 30;
/** Quantas gravações uma voz pode guardar e o tamanho máximo de cada uma. */
export const MAX_REFERENCE_FILES = 20;
export const MAX_REFERENCE_FILE_SECONDS = 300;
export const MAX_REFERENCE_BYTES = 25 * 1024 * 1024;
export const MAX_VOICE_TEXT_LENGTH = 5000;
export const VOICE_EXPORT_FORMATS = ['wav', 'mp3', 'pcm', 'ogg'] as const;
export type VoiceExportFormat = (typeof VOICE_EXPORT_FORMATS)[number];

const settingsFields = {
  accent: z.enum(['pt-BR', 'pt-PT', 'none']).nullable().optional(),
  style: z.enum(VOICE_STYLE_IDS).nullable().optional(),
  instructions: z.string().trim().max(1000).nullable().optional(),
  speed: z.number().min(0.25).max(4).nullable().optional(),
};

export const voiceProfileInputSchema = z
  .object({
    name: z.string().trim().min(2, 'Informe um nome.').max(80),
    description: z.string().trim().max(500).nullable().optional(),
    kind: z.enum(['PRESET', 'CLONE']),
    modelId: z.string().trim().min(3).max(120),
    presetVoice: z.string().trim().max(120).nullable().optional(),
    ...settingsFields,
    voiceOwner: z.string().trim().min(2, 'Informe de quem é a voz.').max(120).optional(),
    authorizationAccepted: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'CLONE') {
      if (!v.voiceOwner)
        ctx.addIssue({ code: 'custom', path: ['voiceOwner'], message: 'Informe de quem é a voz.' });
      if (v.authorizationAccepted !== true)
        ctx.addIssue({
          code: 'custom',
          path: ['authorizationAccepted'],
          message: 'Confirme a autorização para cadastrar uma voz clonada.',
        });
    }
  });
export type VoiceProfileInput = z.input<typeof voiceProfileInputSchema>;

export const voiceProfileUpdateSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  presetVoice: z.string().trim().max(120).nullable().optional(),
  ...settingsFields,
});

export const voiceGenerateSchema = z.object({
  profileId: z.string().uuid(),
  text: z.string().trim().min(1, 'Digite o texto.').max(MAX_VOICE_TEXT_LENGTH),
  name: z.string().trim().max(120).optional(),
  ...settingsFields,
  format: z.enum(VOICE_EXPORT_FORMATS).default('mp3'),
});

export interface SpeechModelDTO {
  id: string;
  name: string;
  description: string;
  voices: string[];
  voicesPublished: boolean;
  formats: ('mp3' | 'wav' | 'pcm')[];
  supportsInstructions: boolean;
  speed: { min: number; max: number } | null;
  cloning: { supported: boolean; maxReferences: number };
  /** Preço de tabela do catálogo (US$ por token); não é o custo real. */
  promptPrice: number | null;
  completionPrice: number | null;
  enabled: boolean;
  maxReferenceSeconds: number | null;
  defaultVoice: string | null;
  defaultInstructions: string | null;
}

export interface VoiceModelsDTO {
  models: SpeechModelDTO[];
  defaults: { tts: string | null; clone: string | null };
  styles: { id: string; label: string }[];
  accents: { id: string; label: string }[];
  /** Conversão de voz para voz: nenhum provedor compatível está configurado. */
  conversion: { available: boolean; reason: string };
}

export type VoiceProfileStatus = 'READY' | 'NEEDS_REFERENCE' | 'MODEL_UNAVAILABLE' | 'UNKNOWN';

export interface VoiceReferenceDTO {
  id: string;
  originalName: string;
  seconds: number;
  size: number;
  transcript: string | null;
  position: number;
  createdAt: string;
  /** Como entra na referência enviada ao modelo: inteira, cortada ou fora do limite de tempo. */
  use: 'full' | 'partial' | 'unused';
  usedSeconds: number;
  warnings?: string[];
}

export interface VoiceProfileDTO {
  id: string;
  name: string;
  description: string | null;
  kind: 'PRESET' | 'CLONE';
  modelId: string;
  modelName: string | null;
  presetVoice: string | null;
  style: string | null;
  instructions: string | null;
  speed: number | null;
  accent: 'pt-BR' | 'pt-PT' | 'none';
  voiceOwner: string | null;
  authorizedAt: string | null;
  status: VoiceProfileStatus;
  statusReason: string | null;
  references: VoiceReferenceDTO[];
  maxReferences: number;
  /** Tempo máximo de gravações juntadas e enviadas ao modelo (s). */
  maxReferenceSeconds: number;
  /** Quanto das gravações guardadas entra, de fato, na referência. */
  usedReferenceSeconds: number;
  totalReferenceSeconds: number;
  generationCount: number;
  agentCount: number;
  createdAt: string;
}

export type VoiceGenerationStatusValue = 'QUEUED' | 'PROCESSING' | 'DONE' | 'FAILED';

export interface VoiceGenerationDTO {
  id: string;
  name: string;
  profileId: string | null;
  profileName: string | null;
  modelId: string;
  mode: 'TEXT_TO_SPEECH' | 'VOICE_CONVERSION';
  status: VoiceGenerationStatusValue;
  text: string | null;
  instructions: string | null;
  source: string;
  format: string | null;
  seconds: number | null;
  size: number | null;
  error: string | null;
  attempts: number;
  costUsd: number | null;
  costConfirmed: boolean;
  inputChars: number;
  createdAt: string;
  completedAt: string | null;
}

export const VOICE_QUEUE = 'voice-generation';
export interface VoiceJob {
  generationId: string;
}
