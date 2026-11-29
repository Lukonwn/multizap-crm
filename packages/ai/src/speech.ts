/**
 * Catálogo e capacidades dos modelos de fala (TTS) da OpenRouter.
 * Tudo aqui é derivado do catálogo oficial (GET /api/v1/audio/speech/models): nada é presumido
 * por nome de modelo, e os identificadores padrão ficam SOMENTE neste arquivo.
 */

/** Modelo padrão inicial para texto → fala (vozes prontas do próprio modelo). */
export const DEFAULT_TTS_MODEL = 'google/gemini-3.8-flash-tts';
/** Sugestão (não obrigatória) para clonagem por referência: só vale se estiver no catálogo. */
export const SUGGESTED_CLONE_MODEL = 'fish-audio/s2.1-pro';

export type SpeechFormat = 'mp3' | 'wav' | 'pcm';

export interface SpeechModel {
  id: string;
  name: string;
  description: string;
  /** Vozes prontas publicadas (vazio quando o modelo não publica lista). */
  voices: string[];
  /** false = o catálogo não publica a lista de vozes ("unknown"). */
  voicesPublished: boolean;
  formats: SpeechFormat[];
  /** Aceita instruções de interpretação em linguagem natural. */
  supportsInstructions: boolean;
  speed: { min: number; max: number } | null;
  /** Clonagem por referência (input_references com áudio). */
  cloning: { supported: boolean; maxReferences: number };
  /** Dólares por token de entrada/saída, conforme o catálogo (preço de tabela, não custo real). */
  promptPrice: number | null;
  completionPrice: number | null;
}

type Json = Record<string, unknown>;
const asObj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : null;
};

/** Converte a resposta do catálogo de fala em capacidades tipadas. */
export function parseSpeechModels(body: unknown): SpeechModel[] {
  const out: SpeechModel[] = [];
  for (const raw of asArr(asObj(body).data)) {
    const m = asObj(raw);
    if (typeof m.id !== 'string') continue;
    const speech = asArr(m.output_modalities)
      .map(asObj)
      .find((o) => o.type === 'speech');
    if (!speech) continue;
    const sp = asObj(speech.supported_parameters);
    const voice = asObj(sp.voice);
    const voices = asArr(voice.values).filter((v): v is string => typeof v === 'string');
    const fmt = asArr(asObj(sp.response_format).values).filter(
      (f): f is SpeechFormat => f === 'mp3' || f === 'wav' || f === 'pcm',
    );
    const speed = asObj(sp.speed);
    const audioIn = asArr(m.input_modalities)
      .map(asObj)
      .find((i) => i.type === 'audio');
    const refs = asObj(asObj(audioIn?.supported_inputs).references);
    const maxRefs = num(refs.max) ?? 0;
    const pricing = asObj(m.pricing);
    out.push({
      id: m.id,
      name: typeof m.name === 'string' ? m.name : m.id,
      description: typeof m.description === 'string' ? m.description : '',
      voices,
      voicesPublished: voice.type === 'enum' && voices.length > 0,
      formats: fmt,
      supportsInstructions: 'instructions' in sp,
      speed:
        speed.type === 'range' && num(speed.min) !== null && num(speed.max) !== null
          ? { min: num(speed.min)!, max: num(speed.max)! }
          : null,
      cloning: { supported: !!audioIn && maxRefs >= 1, maxReferences: Math.max(0, maxRefs) },
      promptPrice: num(pricing.prompt),
      completionPrice: num(pricing.completion),
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Formato pedido ao provedor: prefere um que carregue cabeçalho (wav, mp3) — o ffmpeg
 * identifica sozinho. PCM cru só quando é o único disponível.
 */
export function pickSpeechFormat(model: Pick<SpeechModel, 'formats'>): SpeechFormat {
  if (model.formats.includes('wav')) return 'wav';
  if (model.formats.includes('mp3')) return 'mp3';
  return 'pcm';
}

/** Taxa de amostragem do PCM cru (documentada pela OpenRouter para cada provedor; padrão 24 kHz). */
export function pcmSampleRate(modelId: string): number {
  if (modelId.startsWith('heygen/')) return 44100; // HeyGen: pcm 44,1 kHz mono
  return 24000; // Gemini, Azure e demais: 24 kHz mono
}

export type PauseLevel = 'curta' | 'media' | 'longa';
/** Duração real do silêncio inserido (segundos) para cada marcação de pausa. */
export const PAUSE_SECONDS: Record<PauseLevel, number> = { curta: 0.4, media: 0.8, longa: 1.5 };

export type TextSegment = { type: 'speech'; text: string } | { type: 'pause'; seconds: number };

const PAUSE_TAG = /\[\s*pausa(?:\s+(curta|m[eé]dia|longa|\d+(?:[.,]\d+)?\s*s))?\s*\]/gi;

/**
 * Divide o texto nas marcações de pausa ("[pausa]", "[pausa curta|média|longa]", "[pausa 1,5s]").
 * As marcações NUNCA vão ao modelo (seriam lidas em voz alta): cada trecho de fala é gerado
 * separadamente e o silêncio é inserido de verdade na montagem do áudio.
 */
export function splitPauses(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let last = 0;
  const push = (t: string) => {
    const clean = t.trim();
    if (clean) segments.push({ type: 'speech', text: clean });
  };
  for (const m of text.matchAll(PAUSE_TAG)) {
    push(text.slice(last, m.index));
    const kind = (m[1] ?? 'media').toLowerCase().replace('é', 'e');
    let seconds: number;
    if (/s$/.test(kind)) seconds = Math.min(5, Number(kind.replace(',', '.').replace('s', '')));
    else seconds = PAUSE_SECONDS[kind as PauseLevel] ?? PAUSE_SECONDS.media;
    if (Number.isFinite(seconds) && seconds > 0) segments.push({ type: 'pause', seconds });
    last = (m.index ?? 0) + m[0].length;
  }
  push(text.slice(last));
  // Pausas nas pontas ou repetidas não fazem sentido: remove.
  const merged: TextSegment[] = [];
  for (const s of segments) {
    const prev = merged[merged.length - 1];
    if (s.type === 'pause') {
      if (!prev || prev.type === 'pause') {
        if (prev && prev.type === 'pause') prev.seconds = Math.min(5, prev.seconds + s.seconds);
        continue;
      }
    }
    merged.push({ ...s });
  }
  while (merged.length && merged[merged.length - 1]!.type === 'pause') merged.pop();
  return merged;
}

/** Interpretações prontas (viram `instructions`, só quando o modelo as aceita). */
export const STYLE_PRESETS: { id: string; label: string; instructions: string }[] = [
  { id: 'natural', label: 'Natural', instructions: 'Fale de forma natural, como numa conversa.' },
  {
    id: 'acolhedora',
    label: 'Acolhedora',
    instructions: 'Fale com um tom acolhedor, caloroso e gentil.',
  },
  {
    id: 'descontraida',
    label: 'Descontraída',
    instructions: 'Fale de modo descontraído e leve, com informalidade.',
  },
  { id: 'seria', label: 'Séria', instructions: 'Fale em tom sério, firme e objetivo.' },
  {
    id: 'animada',
    label: 'Animada',
    instructions: 'Fale com energia e entusiasmo, de forma animada.',
  },
  {
    id: 'emocionada',
    label: 'Emocionada',
    instructions: 'Fale com emoção, com voz sensível e expressiva.',
  },
  {
    id: 'confiante',
    label: 'Confiante',
    instructions: 'Fale com confiança e segurança, de forma clara.',
  },
  {
    id: 'sussurrada',
    label: 'Sussurrada',
    instructions: 'Fale sussurrando, em voz baixa e próxima.',
  },
  { id: 'calma', label: 'Calma', instructions: 'Fale com calma, em ritmo tranquilo e voz suave.' },
  {
    id: 'comercial',
    label: 'Comercial',
    instructions: 'Fale em tom comercial, persuasivo e convidativo.',
  },
];

/** Sotaque/idioma pedido ao modelo (só vale onde há `instructions`). */
export const ACCENTS = [
  {
    id: 'pt-BR',
    label: 'Português do Brasil',
    instructions: 'Português do Brasil, sotaque brasileiro.',
  },
  {
    id: 'pt-PT',
    label: 'Português de Portugal',
    instructions: 'Português de Portugal, sotaque europeu.',
  },
  { id: 'none', label: 'Automático (deixar o modelo decidir)', instructions: '' },
] as const;
export type AccentId = (typeof ACCENTS)[number]['id'];
/** Padrão de toda voz nova ou antiga sem sotaque definido. */
export const DEFAULT_ACCENT: AccentId = 'pt-BR';

/** Instruções finais: sotaque + estilo escolhido + texto livre (null se o modelo não aceita instruções). */
export function buildInstructions(
  model: Pick<SpeechModel, 'supportsInstructions'>,
  opts: { style?: string | null; custom?: string | null; accent?: string | null },
): string | null {
  if (!model.supportsInstructions) return null;
  const accent = ACCENTS.find((a) => a.id === (opts.accent ?? DEFAULT_ACCENT))?.instructions;
  const preset = STYLE_PRESETS.find((s) => s.id === opts.style)?.instructions;
  const parts = [accent, preset, opts.custom?.trim()].filter((p): p is string => !!p);
  return parts.length ? parts.join(' ').slice(0, 1000) : null;
}

const strip = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/**
 * O contato pediu resposta em áudio? Só olha o texto da mensagem (o agente não transcreve áudios).
 * Ex.: "me manda um áudio", "pode falar comigo?", "responde por voz".
 */
export function contactWantsAudio(text: string): boolean {
  const t = strip(text);
  return (
    /\b(audio|audios)\b/.test(t) ||
    /mensagem de voz|nota de voz|por voz|em voz|fala comigo|falar comigo|me fala|ouvir sua voz|escutar sua voz/.test(
      t,
    )
  );
}

/**
 * Áudio muito mais longo do que o texto justifica (o modelo "enrolou"/alucinou)? Considera ~13
 * caracteres por segundo de fala, as pausas pedidas e uma folga generosa para ritmos lentos.
 */
export function suspiciousSpeechLength(
  text: string,
  seconds: number,
): { suspicious: boolean; expected: number } {
  const segs = splitPauses(text);
  const chars = segs.reduce((n, s) => n + (s.type === 'speech' ? s.text.length : 0), 0);
  const pauses = segs.reduce((n, s) => n + (s.type === 'pause' ? s.seconds : 0), 0);
  const expected = chars / 13 + pauses;
  return { suspicious: seconds > expected * 2.5 + 8, expected: Math.round(expected) };
}
