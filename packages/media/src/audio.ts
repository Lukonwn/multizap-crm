import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { detectAudio, type AudioKind } from './detect';
import { DEFAULT_MEDIA_LIMITS, MediaError, type MediaLimits } from './limits';

export const VOICE_MIME = 'audio/ogg; codecs=opus';
const WAVEFORM_SAMPLES = 64;

export interface VoiceNote {
  /** OGG/Opus mono, pronto para enviar como mensagem de voz (ptt). */
  buffer: Buffer;
  mimeType: typeof VOICE_MIME;
  seconds: number;
  /** 64 amostras (0–100), formato esperado pelo WhatsApp. */
  waveform: number[];
  /** Hash do arquivo ORIGINAL (a saída Ogg muda a cada conversão): base da deduplicação. */
  sha256: string;
  size: number;
  sourceKind: AudioKind;
}

function run(
  cmd: string,
  args: string[],
  timeoutMs: number,
  collect: 'stdout' | 'none' = 'none',
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let stderr = '';
    const timer = setTimeout(() => {
      p.kill('SIGKILL');
      reject(new MediaError('CONVERSION_FAILED', 'A conversão demorou demais e foi cancelada.'));
    }, timeoutMs);
    p.stdout.on('data', (d: Buffer) => collect === 'stdout' && out.push(d));
    p.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-2000)));
    p.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        e.code === 'ENOENT'
          ? new MediaError('FFMPEG_UNAVAILABLE', 'Conversão de áudio indisponível neste servidor.')
          : new MediaError('CONVERSION_FAILED', 'Falha ao executar a conversão.'),
      );
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else
        reject(
          new MediaError(
            'CORRUPT',
            'Não foi possível ler o áudio. O arquivo parece inválido ou corrompido.',
          ),
        );
    });
  });
}

/** Executa o ffmpeg (nome fixo, sem shell) com tempo limite; `stdout` devolve a saída. */
export function runFfmpeg(args: string[], timeoutMs: number, stdout = false): Promise<Buffer> {
  return run('ffmpeg', args, timeoutMs, stdout ? 'stdout' : 'none');
}

/** Reduz amostras PCM s16le a N barras 0–100 (pico por janela, normalizado). */
export function waveformFromPcm(pcm: Buffer, bars = WAVEFORM_SAMPLES): number[] {
  const n = Math.floor(pcm.length / 2);
  if (n === 0) return new Array<number>(bars).fill(0);
  const win = Math.max(1, Math.floor(n / bars));
  const peaks: number[] = [];
  for (let i = 0; i < bars; i++) {
    let peak = 0;
    const start = i * win;
    const end = i === bars - 1 ? n : Math.min(n, start + win);
    for (let j = start; j < end; j++) peak = Math.max(peak, Math.abs(pcm.readInt16LE(j * 2)));
    peaks.push(peak);
  }
  const max = Math.max(...peaks, 1);
  return peaks.map((p) => Math.round((p / max) * 100));
}

/**
 * Valida (pelo conteúdo) e converte qualquer áudio suportado para OGG/Opus mono 48 kHz,
 * calculando duração e onda. Usa diretório temporário próprio, sempre removido ao final.
 */
export async function convertToVoiceNote(
  input: Buffer,
  limits: Partial<MediaLimits> = {},
): Promise<VoiceNote> {
  const l = { ...DEFAULT_MEDIA_LIMITS, ...limits };
  if (input.length === 0) throw new MediaError('EMPTY', 'O arquivo está vazio.');
  if (input.length > l.maxAudioBytes)
    throw new MediaError(
      'TOO_LARGE',
      `Áudio maior que o limite de ${Math.round(l.maxAudioBytes / 1048576)} MB.`,
    );
  const sourceKind = detectAudio(input);
  if (!sourceKind)
    throw new MediaError(
      'UNSUPPORTED_TYPE',
      'Formato de áudio não suportado. Use MP3, M4A, WAV, OGG, Opus ou WebM.',
    );

  const dir = await mkdtemp(join(tmpdir(), 'mz-audio-'));
  try {
    const src = join(dir, 'in.bin');
    const dst = join(dir, 'out.ogg');
    await writeFile(src, input, { mode: 0o600 });
    // Decodifica primeiro para PCM: valida o arquivo, mede a duração real e gera a onda.
    const pcm = await run(
      'ffmpeg',
      ['-nostdin', '-v', 'error', '-i', src, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'],
      l.convertTimeoutMs,
      'stdout',
    );
    const seconds = Math.round(pcm.length / 2 / 8000);
    if (pcm.length < 800) throw new MediaError('CORRUPT', 'O áudio não tem conteúdo audível.');
    if (seconds > l.maxAudioSeconds)
      throw new MediaError(
        'TOO_LONG',
        `Áudio maior que o limite de ${Math.round(l.maxAudioSeconds / 60)} minutos.`,
      );
    await run(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-y',
        '-i',
        src,
        '-vn',
        '-map_metadata',
        '-1',
        '-ac',
        '1',
        '-ar',
        '48000',
        '-c:a',
        'libopus',
        '-b:a',
        '32k',
        '-application',
        'voip',
        '-f',
        'ogg',
        dst,
      ],
      l.convertTimeoutMs,
    );
    const buffer = await readFile(dst);
    if (buffer.length === 0)
      throw new MediaError('CONVERSION_FAILED', 'A conversão não gerou áudio.');
    return {
      buffer,
      mimeType: VOICE_MIME,
      seconds: Math.max(1, seconds),
      waveform: waveformFromPcm(pcm),
      sha256: createHash('sha256').update(input).digest('hex'),
      size: buffer.length,
      sourceKind,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
