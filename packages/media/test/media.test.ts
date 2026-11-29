import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  MediaError,
  assertImage,
  convertToVoiceNote,
  detectAudio,
  detectImage,
  safeFileName,
  waveformFromPcm,
} from '../src';

let dir: string;
const gen = (name: string, args: string[]) => {
  const out = join(dir, name);
  execFileSync(
    'ffmpeg',
    ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', ...args, out],
    { stdio: 'ignore' },
  );
  return readFileSync(out);
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'mz-test-'));
});

describe('detecção por conteúdo', () => {
  it('reconhece formatos de áudio reais', () => {
    expect(detectAudio(gen('a.mp3', ['-c:a', 'libmp3lame']))).toBe('mp3');
    expect(detectAudio(gen('a.wav', []))).toBe('wav');
    expect(detectAudio(gen('a.m4a', ['-c:a', 'aac']))).toBe('m4a');
    expect(detectAudio(gen('a.ogg', ['-c:a', 'libopus']))).toBe('ogg');
    expect(detectAudio(gen('a.webm', ['-c:a', 'libopus']))).toBe('webm');
  });
  it('não confia na extensão: texto e executável não são áudio', () => {
    expect(detectAudio(Buffer.from('MZ' + 'x'.repeat(100)))).toBeNull();
    expect(detectAudio(Buffer.from('<script>alert(1)</script>'.padEnd(64, ' ')))).toBeNull();
  });
  it('reconhece imagens e rejeita o resto', () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(32),
    ]);
    expect(detectImage(png)).toBe('png');
    expect(() => assertImage(Buffer.from('GIF89a' + 'x'.repeat(40)), 1000)).toThrow(MediaError);
    expect(() => assertImage(png, 10)).toThrow(/limite/);
    expect(() => assertImage(Buffer.alloc(0), 10)).toThrow(/vazio/);
  });
});

describe('conversão para mensagem de voz', () => {
  it.each([
    ['mp3', ['-c:a', 'libmp3lame']],
    ['wav', []],
    ['m4a', ['-c:a', 'aac']],
    ['webm', ['-c:a', 'libopus']],
  ] as const)('converte %s em OGG/Opus mono com duração e onda', async (ext, args) => {
    const v = await convertToVoiceNote(gen(`c.${ext}`, [...args]));
    expect(v.buffer.subarray(0, 4).toString()).toBe('OggS');
    expect(v.mimeType).toBe('audio/ogg; codecs=opus');
    expect(v.seconds).toBeGreaterThanOrEqual(2);
    expect(v.seconds).toBeLessThanOrEqual(3);
    expect(v.waveform).toHaveLength(64);
    expect(Math.max(...v.waveform)).toBe(100);
    expect(v.sha256).toMatch(/^[0-9a-f]{64}$/);
    // O resultado é realmente Opus mono (não só renomeado).
    const out = join(dir, `probe-${ext}.ogg`);
    writeFileSync(out, v.buffer);
    const info = execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'stream=codec_name,channels', '-of', 'csv=p=0', out],
      { stdio: 'pipe' },
    )
      .toString()
      .trim();
    expect(info).toBe('opus,1');
  });
  it('converte duas vezes com resultado consistente', async () => {
    const src = gen('d.wav', []);
    const a = await convertToVoiceNote(src);
    const b = await convertToVoiceNote(src);
    expect(a.seconds).toBe(b.seconds);
    expect(a.sha256).toHaveLength(64);
  });
  it('rejeita arquivo corrompido com cabeçalho de mp3', async () => {
    const bad = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200, 7)]);
    await expect(convertToVoiceNote(bad)).rejects.toMatchObject({ code: 'CORRUPT' });
  });
  it('rejeita tipo não suportado, vazio, grande e longo', async () => {
    await expect(convertToVoiceNote(Buffer.from('hello world, not audio'))).rejects.toMatchObject({
      code: 'UNSUPPORTED_TYPE',
    });
    await expect(convertToVoiceNote(Buffer.alloc(0))).rejects.toMatchObject({ code: 'EMPTY' });
    await expect(
      convertToVoiceNote(gen('e.wav', []), { maxAudioBytes: 100 }),
    ).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await expect(
      convertToVoiceNote(gen('f.wav', []), { maxAudioSeconds: 1 }),
    ).rejects.toMatchObject({ code: 'TOO_LONG' });
  });
  it('não deixa arquivos temporários para trás', async () => {
    const before = readdirSync(tmpdir()).filter((f) => f.startsWith('mz-audio-')).length;
    await convertToVoiceNote(gen('g.wav', []));
    await convertToVoiceNote(Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200, 7)])).catch(
      () => undefined,
    );
    const after = readdirSync(tmpdir()).filter((f) => f.startsWith('mz-audio-')).length;
    expect(after).toBe(before);
  });
});

describe('utilitários', () => {
  it('onda: silêncio vira zeros e picos são normalizados', () => {
    expect(waveformFromPcm(Buffer.alloc(0)).every((v) => v === 0)).toBe(true);
    const pcm = Buffer.alloc(2000);
    pcm.writeInt16LE(8000, 500);
    expect(Math.max(...waveformFromPcm(pcm))).toBe(100);
  });
  it('nome de arquivo seguro', () => {
    expect(safeFileName('../../etc/passwd', 'x')).toBe('passwd');
    expect(safeFileName('a"b\r\n.mp3', 'x')).toBe('ab.mp3');
    expect(safeFileName('..', 'audio.ogg')).toBe('audio.ogg');
  });
});
