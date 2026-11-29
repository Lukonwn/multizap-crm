import { MediaError } from './limits';

export type ImageKind = 'jpeg' | 'png' | 'webp';
export type AudioKind = 'mp3' | 'm4a' | 'wav' | 'ogg' | 'webm' | 'aac';

export const IMAGE_MIME: Record<ImageKind, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

const startsWith = (b: Buffer, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);
const ascii = (b: Buffer, from: number, to: number) => b.subarray(from, to).toString('latin1');

/** Detecta imagem pelo conteúdo (magic bytes), ignorando extensão e MIME informados. */
export function detectImage(b: Buffer): ImageKind | null {
  if (b.length < 12) return null;
  if (startsWith(b, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'webp';
  return null;
}

/** Detecta áudio pelo conteúdo. Contêineres suspeitos (ex.: vídeo) retornam null. */
export function detectAudio(b: Buffer): AudioKind | null {
  if (b.length < 12) return null;
  if (ascii(b, 0, 3) === 'ID3') return 'mp3';
  if (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0) {
    // Quadro MPEG: camada III = mp3; camada 00 + ADTS = aac.
    const layer = (b[1]! >> 1) & 0x03;
    return layer === 0 ? 'aac' : 'mp3';
  }
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WAVE') return 'wav';
  if (ascii(b, 0, 4) === 'OggS') return 'ogg';
  if (startsWith(b, [0x1a, 0x45, 0xdf, 0xa3])) return 'webm';
  if (ascii(b, 4, 8) === 'ftyp') {
    const brand = ascii(b, 8, 12);
    if (['M4A ', 'M4B ', 'mp42', 'isom', 'iso2', 'M4P '].includes(brand)) return 'm4a';
  }
  return null;
}

export function assertImage(
  b: Buffer,
  maxBytes: number,
): { kind: ImageKind; mimeType: string; size: number } {
  if (b.length === 0) throw new MediaError('EMPTY', 'O arquivo está vazio.');
  if (b.length > maxBytes)
    throw new MediaError(
      'TOO_LARGE',
      `Imagem maior que o limite de ${Math.round(maxBytes / 1048576)} MB.`,
    );
  const kind = detectImage(b);
  if (!kind)
    throw new MediaError(
      'UNSUPPORTED_TYPE',
      'Formato de imagem não suportado. Use JPG, PNG ou WebP.',
    );
  return { kind, mimeType: IMAGE_MIME[kind], size: b.length };
}

/** Nome seguro para download: sem caminhos, sem caracteres de controle. */
export function safeFileName(name: string, fallback: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f"<>:|?*]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback;
}
