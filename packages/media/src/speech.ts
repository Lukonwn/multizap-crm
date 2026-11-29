import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFfmpeg } from './audio';
import { detectAudio } from './detect';
import { MediaError } from './limits';

/** Taxa de trabalho do Laboratório: PCM 16 bits mono. */
export const LAB_SAMPLE_RATE = 24000;

/** Envolve PCM cru (s16le mono) num cabeçalho WAV. */
export function pcmToWav(pcm: Buffer, sampleRate = LAB_SAMPLE_RATE): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Decodifica qualquer áudio reconhecido para PCM s16le mono na taxa do Laboratório. */
export async function decodeToPcm(
  input: Buffer,
  timeoutMs = 60_000,
  sampleRate = LAB_SAMPLE_RATE,
): Promise<Buffer> {
  if (!detectAudio(input))
    throw new MediaError(
      'UNSUPPORTED_TYPE',
      'O provedor devolveu um áudio em formato desconhecido.',
    );
  return withFiles(input, async (src) =>
    runFfmpeg(
      [
        '-nostdin',
        '-v',
        'error',
        '-i',
        src,
        '-vn',
        '-ac',
        '1',
        '-ar',
        String(sampleRate),
        '-f',
        's16le',
        '-',
      ],
      timeoutMs,
      true,
    ),
  );
}

async function withFiles<T>(
  input: Buffer,
  fn: (src: string, dir: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'mz-speech-'));
  try {
    const src = join(dir, 'in.bin');
    await writeFile(src, input, { mode: 0o600 });
    return await fn(src, dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export type SpeechPart =
  { type: 'audio'; data: Buffer; sampleRate?: number } | { type: 'pause'; seconds: number };

/**
 * Monta a fala final: cada trecho gerado é decodificado e as pausas viram SILÊNCIO real
 * (zeros), sem nenhuma marcação enviada ao modelo. Devolve WAV 24 kHz mono.
 */
export async function assembleSpeech(parts: SpeechPart[], timeoutMs = 60_000): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for (const p of parts) {
    if (p.type === 'pause') {
      const samples = Math.round(Math.min(5, Math.max(0, p.seconds)) * LAB_SAMPLE_RATE);
      chunks.push(Buffer.alloc(samples * 2));
    } else if (p.sampleRate && !detectAudio(p.data)) {
      // PCM cru: reamostra para a taxa do Laboratório.
      const wav = pcmToWav(p.data, p.sampleRate);
      chunks.push(await decodeToPcm(wav, timeoutMs));
    } else {
      chunks.push(await decodeToPcm(p.data, timeoutMs));
    }
  }
  return pcmToWav(Buffer.concat(chunks));
}

export type ExportFormat = 'wav' | 'mp3' | 'pcm' | 'ogg';

export const EXPORT_MIME: Record<ExportFormat, string> = {
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  pcm: 'audio/pcm',
  ogg: 'audio/ogg',
};

/** Exporta o WAV do Laboratório. OGG aqui é Opus real (arquivo comum, não mensagem de voz). */
export async function exportAudio(
  wav: Buffer,
  format: ExportFormat,
  timeoutMs = 60_000,
): Promise<Buffer> {
  if (format === 'wav') return wav;
  if (format === 'pcm') return decodeToPcm(wav, timeoutMs);
  const codec =
    format === 'mp3'
      ? ['-c:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3']
      : ['-c:a', 'libopus', '-b:a', '48k', '-f', 'ogg'];
  return withFiles(wav, async (src, dir) => {
    const dst = join(dir, `out.${format}`);
    await runFfmpeg(
      ['-nostdin', '-v', 'error', '-y', '-i', src, '-vn', '-map_metadata', '-1', ...codec, dst],
      timeoutMs,
    );
    return readFile(dst);
  });
}

export interface ReferenceAudio {
  /** WAV mono 24 kHz, 16 bits. */
  wav: Buffer;
  seconds: number;
  sha256: string;
  size: number;
  /** Avisos de qualidade (não bloqueiam): curto, baixo, saturado. */
  warnings: string[];
}

/** Valida e normaliza uma gravação de referência de voz. Limites vêm do modelo/configuração. */
export async function normalizeReference(
  input: Buffer,
  opts: { maxBytes: number; maxSeconds: number; minSeconds?: number; timeoutMs?: number },
): Promise<ReferenceAudio> {
  if (!input.length) throw new MediaError('EMPTY', 'O arquivo está vazio.');
  if (input.length > opts.maxBytes)
    throw new MediaError(
      'TOO_LARGE',
      `Arquivo maior que o limite de ${Math.round(opts.maxBytes / 1048576)} MB.`,
    );
  if (!detectAudio(input))
    throw new MediaError(
      'UNSUPPORTED_TYPE',
      'Formato de áudio não suportado. Use MP3, M4A, WAV, OGG, Opus ou WebM.',
    );
  let pcm: Buffer;
  try {
    pcm = await decodeToPcm(input, opts.timeoutMs);
  } catch (err) {
    if (err instanceof MediaError && err.code === 'CORRUPT')
      throw new MediaError(
        'CORRUPT',
        'Não foi possível ler o áudio. O arquivo parece inválido ou corrompido.',
      );
    throw err;
  }
  const seconds = pcm.length / 2 / LAB_SAMPLE_RATE;
  if (seconds < (opts.minSeconds ?? 1))
    throw new MediaError('CORRUPT', 'O áudio é curto demais para servir de referência.');
  if (seconds > opts.maxSeconds)
    throw new MediaError(
      'TOO_LONG',
      `A referência passa do limite de ${opts.maxSeconds} segundos para este modelo.`,
    );

  let peak = 0;
  let sumSq = 0;
  let clipped = 0;
  const n = pcm.length / 2;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * 2);
    const a = Math.abs(v);
    if (a > peak) peak = a;
    if (a >= 32700) clipped++;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / n);
  if (peak < 300) throw new MediaError('CORRUPT', 'O áudio está em silêncio.');
  const warnings: string[] = [];
  if (seconds < 5)
    warnings.push('Referência curta: gravações de 10 a 30 segundos costumam clonar melhor.');
  if (rms < 400) warnings.push('Volume baixo: grave mais perto do microfone.');
  if (clipped / n > 0.005)
    warnings.push('Áudio estourado (distorção): reduza o volume da gravação.');
  const wav = pcmToWav(pcm);
  return {
    wav,
    seconds: Math.round(seconds * 10) / 10,
    sha256: createHash('sha256').update(input).digest('hex'),
    size: wav.length,
    warnings,
  };
}

/** Máximo de bytes de uma referência enviada ao provedor (a OpenRouter aceita 15 MiB; deixamos folga). */
export const MAX_COMBINED_REFERENCE_BYTES = 14 * 1024 * 1024;
const GAP_SECONDS = 0.3;
const MIN_USABLE_SECONDS = 1.5;

export type ReferenceUse = 'full' | 'partial' | 'unused';
export interface ReferencePlanItem {
  index: number;
  use: ReferenceUse;
  /** Segundos desta gravação que entram na referência. */
  seconds: number;
}

/** Tempo máximo possível de uma referência em WAV 24 kHz mono, pelo limite de bytes. */
export const maxCombinedSeconds = () =>
  Math.floor(MAX_COMBINED_REFERENCE_BYTES / (LAB_SAMPLE_RATE * 2));

/**
 * Decide quais gravações (na ordem) entram na referência única: inteiras enquanto couberem, a
 * última cortada se sobrar tempo útil, o resto fica de fora. `budget` é o tempo máximo configurado.
 */
export function planReferences(
  clips: { seconds: number }[],
  budgetSeconds: number,
): { items: ReferencePlanItem[]; usedSeconds: number; budgetSeconds: number } {
  const budget = Math.max(MIN_USABLE_SECONDS, Math.min(budgetSeconds, maxCombinedSeconds()));
  let used = 0;
  const items = clips.map((c, index): ReferencePlanItem => {
    const gap = used > 0 ? GAP_SECONDS : 0;
    const remaining = budget - used - gap;
    if (remaining < MIN_USABLE_SECONDS) return { index, use: 'unused', seconds: 0 };
    if (c.seconds <= remaining) {
      used += gap + c.seconds;
      return { index, use: 'full', seconds: c.seconds };
    }
    used = budget;
    return { index, use: 'partial', seconds: Math.floor(remaining * 10) / 10 };
  });
  return { items, usedSeconds: Math.round(used * 10) / 10, budgetSeconds: budget };
}

/** PCM s16le de um WAV do Laboratório (procura o bloco "data"). */
export function wavPcm(wav: Buffer): Buffer {
  let pos = 12;
  while (pos + 8 <= wav.length) {
    const id = wav.toString('latin1', pos, pos + 4);
    const size = wav.readUInt32LE(pos + 4);
    if (id === 'data') return wav.subarray(pos + 8, Math.min(wav.length, pos + 8 + size));
    pos += 8 + size + (size % 2);
  }
  throw new MediaError('CORRUPT', 'Gravação de referência inválida.');
}

/**
 * Junta as gravações do plano numa única referência WAV (24 kHz mono), com uma pausa curta entre
 * elas. As gravações já estão normalizadas ao serem enviadas, então não precisa de ffmpeg.
 */
export function combineReferences(wavs: Buffer[], plan: ReferencePlanItem[]): Buffer {
  const gap = Buffer.alloc(Math.round(GAP_SECONDS * LAB_SAMPLE_RATE) * 2);
  const parts: Buffer[] = [];
  for (const it of plan) {
    if (it.use === 'unused') continue;
    const pcm = wavPcm(wavs[it.index]!);
    const bytes =
      it.use === 'partial'
        ? Math.min(pcm.length, Math.floor(it.seconds * LAB_SAMPLE_RATE) * 2)
        : pcm.length;
    if (parts.length) parts.push(gap);
    parts.push(pcm.subarray(0, bytes - (bytes % 2)));
  }
  if (!parts.length) throw new MediaError('EMPTY', 'Nenhuma gravação de referência utilizável.');
  return pcmToWav(Buffer.concat(parts));
}
