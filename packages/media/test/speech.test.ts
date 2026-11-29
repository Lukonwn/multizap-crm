import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  MAX_COMBINED_REFERENCE_BYTES,
  assembleSpeech,
  combineReferences,
  maxCombinedSeconds,
  planReferences,
  wavPcm,
  convertToVoiceNote,
  detectAudio,
  exportAudio,
  normalizeReference,
  pcmToWav,
} from '../src';

let dir: string;
const tone = (name: string, seconds: number, args: string[] = [], volume = 0.8) => {
  const out = join(dir, name);
  execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=300:duration=${seconds}`,
      '-af',
      `volume=${volume}`,
      ...args,
      out,
    ],
    { stdio: 'ignore' },
  );
  return readFileSync(out);
};
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'mz-sp-'));
});

describe('montagem da fala', () => {
  it('pausas viram silêncio real e a duração soma trechos + pausas', async () => {
    const a = tone('a.wav', 1);
    const b = tone('b.mp3', 1, ['-c:a', 'libmp3lame']);
    const wav = await assembleSpeech([
      { type: 'audio', data: a },
      { type: 'pause', seconds: 1.5 },
      { type: 'audio', data: b },
    ]);
    expect(detectAudio(wav)).toBe('wav');
    const seconds = (wav.length - 44) / 2 / 24000;
    expect(seconds).toBeGreaterThan(3.3);
    expect(seconds).toBeLessThan(3.8);
    // o meio é silêncio de verdade
    const pcm = wav.subarray(44);
    const mid = pcm.subarray(Math.round(1.1 * 24000) * 2, Math.round(2.3 * 24000) * 2);
    expect(
      Math.max(
        ...Array.from({ length: mid.length / 2 }, (_, i) => Math.abs(mid.readInt16LE(i * 2))),
      ),
    ).toBe(0);
  });
  it('aceita PCM cru com a taxa informada (ex.: 44,1 kHz)', async () => {
    const raw = Buffer.alloc(44100 * 2, 0);
    for (let i = 0; i < 44100; i++)
      raw.writeInt16LE(Math.round(8000 * Math.sin((i / 44100) * 2 * Math.PI * 300)), i * 2);
    const wav = await assembleSpeech([{ type: 'audio', data: raw, sampleRate: 44100 }]);
    expect((wav.length - 44) / 2 / 24000).toBeGreaterThan(0.95);
    expect((wav.length - 44) / 2 / 24000).toBeLessThan(1.05);
  });
  it('recusa áudio de formato desconhecido vindo do provedor', async () => {
    await expect(
      assembleSpeech([{ type: 'audio', data: Buffer.from('<html>erro</html>'.padEnd(64)) }]),
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_TYPE',
    });
  });
});

describe('exportação', () => {
  it.each([
    ['mp3', 'mp3'],
    ['wav', 'wav'],
    ['ogg', 'ogg'],
  ] as const)('exporta %s com codificação real', async (fmt, kind) => {
    const wav = pcmToWav(Buffer.alloc(24000 * 2, 1));
    const out = await exportAudio(tone('e.wav', 1), fmt);
    expect(detectAudio(out)).toBe(kind);
    expect(wav.length).toBeGreaterThan(0);
  });
  it('PCM cru tem o tamanho esperado e OGG vira mensagem de voz Opus', async () => {
    const w = tone('p.wav', 1);
    const pcm = await exportAudio(w, 'pcm');
    expect(pcm.length).toBeGreaterThan(24000 * 2 * 0.95);
    const v = await convertToVoiceNote(w);
    expect(v.mimeType).toBe('audio/ogg; codecs=opus');
  });
});

describe('referências de voz', () => {
  const lim = { maxBytes: 5_000_000, maxSeconds: 30 };
  it('normaliza para WAV mono e informa duração e hash', async () => {
    const r = await normalizeReference(tone('r.mp3', 8, ['-c:a', 'libmp3lame']), lim);
    expect(detectAudio(r.wav)).toBe('wav');
    expect(r.seconds).toBeGreaterThan(7.5);
    expect(r.sha256).toHaveLength(64);
    expect(r.warnings).toEqual([]);
  });
  it('avisa referência curta, baixa e rejeita silêncio, longa demais, inválida e grande', async () => {
    expect((await normalizeReference(tone('c.wav', 2), lim)).warnings.join(' ')).toMatch(/curta/);
    expect((await normalizeReference(tone('q.wav', 8, [], 0.1), lim)).warnings.join(' ')).toMatch(
      /baixo/,
    );
    await expect(normalizeReference(tone('s.wav', 8, [], 0), lim)).rejects.toMatchObject({
      code: 'CORRUPT',
    });
    await expect(
      normalizeReference(tone('l.wav', 8), { ...lim, maxSeconds: 5 }),
    ).rejects.toMatchObject({ code: 'TOO_LONG' });
    await expect(
      normalizeReference(Buffer.from('nao é áudio nenhum, só texto'.padEnd(64)), lim),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_TYPE' });
    await expect(
      normalizeReference(Buffer.concat([Buffer.from('ID3'), Buffer.alloc(300, 9)]), lim),
    ).rejects.toMatchObject({ code: 'CORRUPT' });
    await expect(
      normalizeReference(tone('g.wav', 8), { ...lim, maxBytes: 100 }),
    ).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });
});

describe('referência única a partir de várias gravações', () => {
  it('usa as gravações na ordem, corta a última e deixa de fora o que passa do tempo', () => {
    const plan = planReferences(
      [{ seconds: 30 }, { seconds: 10 }, { seconds: 5 }, { seconds: 8 }],
      120,
    );
    expect(plan.items.map((i) => i.use)).toEqual(['full', 'full', 'full', 'full']);
    expect(plan.usedSeconds).toBeCloseTo(30 + 10 + 5 + 8 + 3 * 0.3, 1);
    const tight = planReferences([{ seconds: 30 }, { seconds: 30 }, { seconds: 30 }], 70);
    expect(tight.items.map((i) => i.use)).toEqual(['full', 'full', 'partial']);
    expect(tight.items[2]!.seconds).toBeCloseTo(9.4, 1);
    expect(tight.usedSeconds).toBe(70);
    const out = planReferences([{ seconds: 60 }, { seconds: 60 }, { seconds: 20 }], 60);
    expect(out.items.map((i) => i.use)).toEqual(['full', 'unused', 'unused']);
  });
  it('o tempo nunca passa do que cabe em 14 MiB', () => {
    const big = planReferences([{ seconds: 290 }, { seconds: 290 }], 99999);
    expect(big.budgetSeconds).toBe(maxCombinedSeconds());
    expect(maxCombinedSeconds() * 24000 * 2).toBeLessThanOrEqual(MAX_COMBINED_REFERENCE_BYTES);
  });
  it('junta os WAVs numa única referência válida, com a duração do plano', async () => {
    const a = pcmToWav(Buffer.alloc(24000 * 2 * 2, 1)); // 2 s
    const b = pcmToWav(Buffer.alloc(24000 * 2 * 3, 2)); // 3 s
    const c = pcmToWav(Buffer.alloc(24000 * 2 * 10, 3)); // 10 s
    const plan = planReferences([{ seconds: 2 }, { seconds: 3 }, { seconds: 10 }], 9);
    const wav = combineReferences([a, b, c], plan.items);
    expect(detectAudio(wav)).toBe('wav');
    const seconds = wavPcm(wav).length / 2 / 24000;
    expect(seconds).toBeGreaterThan(8.9);
    expect(seconds).toBeLessThanOrEqual(9.01);
    expect(wavPcm(wav)[0]).toBe(1); // começa pela primeira gravação
    expect(() => combineReferences([a], [{ index: 0, use: 'unused', seconds: 0 }])).toThrow();
  });
});
