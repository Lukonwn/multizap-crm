import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrisma, type PrismaClient } from '@multizap/database';
import { AI_KEY_AAD } from '@multizap/shared';
import { CredentialCipher } from '@multizap/shared/crypto';
import { LocalStorage, streamToBuffer } from '@multizap/storage';
import { detectAudio, pcmToWav, wavPcm } from '@multizap/media';
import { VoiceGenerator } from '../src/voice/generator';

const prisma: PrismaClient = createPrisma(process.env.TEST_DATABASE_URL!);
afterAll(() => prisma.$disconnect());
const cipher = new CredentialCipher(new Map([[1, randomBytes(32)]]), 1);
const catalog = readFileSync(
  new URL('../../../packages/ai/test/fixtures/speech-models.json', import.meta.url),
  'utf8',
);
const dir = mkdtempSync(join(tmpdir(), 'mz-vw-'));
const tone = (name: string, seconds: number, ext = 'wav') => {
  const out = join(dir, `${name}.${ext}`);
  execFileSync(
    'ffmpeg',
    ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=330:duration=${seconds}`, out],
    { stdio: 'ignore' },
  );
  return readFileSync(out);
};

let storage: LocalStorage;
let calls: { body: Record<string, unknown> }[];
let speechStatus = 200;
let enrolar = false;
let cost: number | null = 0.0042;

const fakeFetch = (async (url: string, init?: RequestInit) => {
  const u = String(url);
  if (u.endsWith('/audio/speech/models'))
    return new Response(catalog, { headers: { 'content-type': 'application/json' } });
  if (u.includes('/generation?id=')) {
    return cost === null
      ? new Response('{}', { status: 404 })
      : new Response(JSON.stringify({ data: { total_cost: cost } }));
  }
  if (u.endsWith('/audio/speech')) {
    const body = JSON.parse(String(init?.body));
    calls.push({ body });
    if (speechStatus !== 200)
      return new Response(JSON.stringify({ error: { message: 'x' } }), { status: speechStatus });
    const isMp3 = body.response_format === 'mp3';
    return new Response(tone(`seg${calls.length}`, enrolar ? 40 : 1, isMp3 ? 'mp3' : 'wav'), {
      headers: {
        'content-type': isMp3 ? 'audio/mpeg' : 'audio/wav',
        'x-generation-id': `gen-${calls.length}`,
      },
    });
  }
  return new Response('{}', { status: 404 });
}) as unknown as typeof fetch;

const mkGen = () =>
  new VoiceGenerator({ prisma, storage, cipher, fetchImpl: fakeFetch, costRetryMs: 0 });

beforeEach(async () => {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(
    `TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} CASCADE`,
  );
  storage = new LocalStorage(mkdtempSync(join(tmpdir(), 'mz-vw-store-')));
  calls = [];
  speechStatus = 200;
  cost = 0.0042;
  await prisma.aiCredential.create({
    data: {
      provider: 'openrouter',
      keyEnc: new Uint8Array(cipher.encrypt('sk-or-test-key', AI_KEY_AAD)),
      keyLast4: ', key'.slice(0, 4),
    },
  });
});

async function preset(over: object = {}) {
  return prisma.voiceProfile.create({
    data: {
      name: 'Kore',
      kind: 'PRESET',
      modelId: 'google/gemini-3.8-flash-tts',
      presetVoice: 'Kore',
      settings: { style: 'calma' },
      ...over,
    },
  });
}
async function request(profileId: string, text: string, modelId = 'google/gemini-3.8-flash-tts') {
  return prisma.voiceGeneration.create({
    data: { profileId, name: 'teste', modelId, text, inputChars: text.length },
  });
}

describe('geração de voz (worker)', () => {
  it('voz pronta: pausas viram silêncio, nada de marcação vai ao modelo e o custo real é registrado', async () => {
    const p = await preset();
    const g = await request(p.id, 'Oi, tudo bem? [pausa longa] Passei para contar uma novidade.');
    await mkGen().process(g.id);
    const after = await prisma.voiceGeneration.findUniqueOrThrow({ where: { id: g.id } });
    expect(after).toMatchObject({
      status: 'DONE',
      format: 'wav',
      mimeType: 'audio/wav',
      costConfirmed: true,
    });
    expect(Number(after.costUsd)).toBeCloseTo(0.0084, 6); // 2 trechos × 0,0042
    expect(after.providerGenerationId).toBe('gen-1');
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.body.input)).toEqual([
      'Oi, tudo bem?',
      'Passei para contar uma novidade.',
    ]);
    expect(JSON.stringify(calls)).not.toMatch(/pausa/i);
    expect(calls[0]!.body).toMatchObject({
      model: 'google/gemini-3.8-flash-tts',
      voice: 'Kore',
      response_format: 'wav',
      instructions:
        'Português do Brasil, sotaque brasileiro. Fale com calma, em ritmo tranquilo e voz suave.',
    });
    const wav = await streamToBuffer(await storage.get(after.storageKey!));
    expect(detectAudio(wav)).toBe('wav');
    expect(after.seconds).toBeGreaterThanOrEqual(3); // 1 + 1,5 + 1
    expect(await prisma.voiceGenerationEvent.count({ where: { generationId: g.id } })).toBe(2);
  });

  it('clonagem: junta todas as gravações numa ÚNICA referência WAV (sem voz) no limite de tempo', async () => {
    const p = await prisma.voiceProfile.create({
      data: { name: 'Ana', kind: 'CLONE', modelId: 'bytedance-seed/seed-audio-1-0', settings: {} },
    });
    for (let i = 0; i < 4; i++) {
      const key = `voices/${p.id}/r${i}.wav`;
      await storage.put(key, pcmToWav(Buffer.alloc(24000 * 2 * 30, i + 1))); // 30 s cada
      await prisma.voiceReference.create({
        data: {
          profileId: p.id,
          storageKey: key,
          originalName: `r${i}`,
          mimeType: 'audio/wav',
          seconds: 30,
          size: 1,
          sha256: `h${i}`,
          position: i,
        },
      });
    }
    await prisma.voiceModelSetting.create({
      data: { modelId: 'bytedance-seed/seed-audio-1-0', maxReferenceSeconds: 120 },
    });
    const g = await request(p.id, 'Olá, aqui é a Ana.', 'bytedance-seed/seed-audio-1-0');
    await mkGen().process(g.id);
    expect((await prisma.voiceGeneration.findUniqueOrThrow({ where: { id: g.id } })).status).toBe(
      'DONE',
    );
    const body = calls[0]!.body as {
      voice?: string;
      response_format: string;
      input_references: { type: string; input_audio: { data: string } }[];
    };
    expect(body.voice).toBeUndefined();
    expect(body.response_format).toBe('mp3');
    expect(body.input_references).toHaveLength(1); // uma só, mesmo com 4 gravações guardadas
    const [head, b64] = body.input_references[0]!.input_audio.data.split(',');
    expect(head).toBe('data:audio/wav;base64');
    const wav = Buffer.from(b64!, 'base64');
    expect(detectAudio(wav)).toBe('wav');
    const seconds = wavPcm(wav).length / 2 / 24000;
    expect(seconds).toBeGreaterThan(119); // 120 s configurados: 3 inteiras + a 4ª cortada
    expect(seconds).toBeLessThanOrEqual(120.01);
    expect(wav.length).toBeLessThan(15 * 1024 * 1024);
    expect(JSON.stringify(calls)).not.toContain('instructions'); // modelo sem instruções
  });

  it('respeita o tempo máximo ajustado no modelo e o limite de 15 MiB', async () => {
    await prisma.voiceModelSetting.create({
      data: { modelId: 'fish-audio/s2.1-pro', maxReferenceSeconds: 40 },
    });
    const p = await prisma.voiceProfile.create({
      data: { name: 'Ana', kind: 'CLONE', modelId: 'fish-audio/s2.1-pro', settings: {} },
    });
    for (let i = 0; i < 3; i++) {
      const key = `voices/${p.id}/s${i}.wav`;
      await storage.put(key, pcmToWav(Buffer.alloc(24000 * 2 * 25, 1))); // 25 s cada
      await prisma.voiceReference.create({
        data: {
          profileId: p.id,
          storageKey: key,
          originalName: `s${i}`,
          mimeType: 'audio/wav',
          seconds: 25,
          size: 1,
          sha256: `k${i}`,
          position: i,
          transcript: `fala ${i}`,
        },
      });
    }
    await mkGen().process((await request(p.id, 'Oi', 'fish-audio/s2.1-pro')).id);
    const refs = (
      calls[0]!.body as {
        input_references: { type: string; input_audio?: { data: string }; text?: string }[];
      }
    ).input_references;
    const audio = refs.find((r) => r.type === 'input_audio')!;
    const seconds =
      wavPcm(Buffer.from(audio.input_audio!.data.split(',')[1]!, 'base64')).length / 2 / 24000;
    expect(seconds).toBeGreaterThan(39);
    expect(seconds).toBeLessThanOrEqual(40.01);
    // transcrição só entra quando todas as gravações usadas têm uma (aqui: 2 usadas)
    expect(refs.find((r) => r.type === 'text')?.text).toBe('fala 0 fala 1');
  });

  it('sotaque: português do Brasil por padrão, e a escolha da voz é respeitada', async () => {
    const send = async (settings: object) => {
      calls = [];
      const p = await preset({ settings });
      await mkGen().process((await request(p.id, 'Oi')).id);
      return (calls[0]!.body as { instructions?: string }).instructions;
    };
    expect(await send({})).toBe('Português do Brasil, sotaque brasileiro.');
    expect(await send({ accent: 'pt-PT' })).toMatch(/Português de Portugal/);
    expect(await send({ accent: 'none' })).toBeUndefined();
  });

  it('padrão de 30 s de referência quando nada foi ajustado', async () => {
    const p = await prisma.voiceProfile.create({
      data: { name: 'Ana', kind: 'CLONE', modelId: 'fish-audio/s2.1-pro', settings: {} },
    });
    for (let i = 0; i < 3; i++) {
      const key = `voices/${p.id}/d${i}.wav`;
      await storage.put(key, pcmToWav(Buffer.alloc(24000 * 2 * 20, 1)));
      await prisma.voiceReference.create({
        data: {
          profileId: p.id,
          storageKey: key,
          originalName: `d${i}`,
          mimeType: 'audio/wav',
          seconds: 20,
          size: 1,
          sha256: `p${i}`,
          position: i,
        },
      });
    }
    await mkGen().process((await request(p.id, 'Oi', 'fish-audio/s2.1-pro')).id);
    const refs = (calls[0]!.body as { input_references: { input_audio: { data: string } }[] })
      .input_references;
    const seconds =
      wavPcm(Buffer.from(refs[0]!.input_audio.data.split(',')[1]!, 'base64')).length / 2 / 24000;
    expect(seconds).toBeGreaterThan(29);
    expect(seconds).toBeLessThanOrEqual(30.01);
  });

  it('áudio muito mais longo que o texto é recusado (modelo enrolou), sem salvar nada', async () => {
    const p = await preset();
    enrolar = true;
    const g = await request(
      p.id,
      'Caramba.. acabei de fazer um empréstimo nesse site e o dinheiro caiu na minha!',
    );
    await mkGen().process(g.id);
    const after = await prisma.voiceGeneration.findUniqueOrThrow({ where: { id: g.id } });
    expect(after.status).toBe('FAILED');
    expect(after.error).toMatch(/provavelmente enrolou/);
    expect(after.storageKey).toBeNull();
    enrolar = false;
  });

  it('custo ainda indisponível não é inventado', async () => {
    cost = null;
    const g = await request((await preset()).id, 'Olá');
    await mkGen().process(g.id);
    const after = await prisma.voiceGeneration.findUniqueOrThrow({ where: { id: g.id } });
    expect(after.status).toBe('DONE');
    expect(after.costUsd).toBeNull();
    expect(after.costConfirmed).toBe(false);
  });

  it('erros do provedor viram mensagem clara, deixam registro e não reprocessam sozinhos', async () => {
    speechStatus = 402;
    const g = await request((await preset()).id, 'Olá');
    const gen = mkGen();
    await gen.process(g.id);
    await gen.process(g.id); // segunda chamada não faz nada (já não está na fila)
    const after = await prisma.voiceGeneration.findUniqueOrThrow({ where: { id: g.id } });
    expect(after).toMatchObject({ status: 'FAILED', attempts: 1 });
    expect(after.error).toMatch(/Sem créditos/);
    expect(calls).toHaveLength(1);
    expect(after.error).not.toContain('sk-or-test-key');
  });

  it('só reserva quem está na fila: dois workers não geram duas vezes', async () => {
    const g = await request((await preset()).id, 'Olá');
    await Promise.all([mkGen().process(g.id), mkGen().process(g.id)]);
    expect(calls).toHaveLength(1);
  });

  it('falha clara quando a voz foi excluída, o modelo saiu do catálogo ou a referência sumiu', async () => {
    const orphan = await prisma.voiceGeneration.create({
      data: { name: 'x', modelId: 'google/gemini-3.8-flash-tts', text: 'Oi' },
    });
    await mkGen().process(orphan.id);
    expect(
      (await prisma.voiceGeneration.findUniqueOrThrow({ where: { id: orphan.id } })).error,
    ).toMatch(/excluída/);

    const p = await preset({ modelId: 'x/inexistente' });
    const g = await request(p.id, 'Oi', 'x/inexistente');
    await mkGen().process(g.id);
    expect((await prisma.voiceGeneration.findUniqueOrThrow({ where: { id: g.id } })).error).toMatch(
      /catálogo/,
    );

    const c = await prisma.voiceProfile.create({
      data: { name: 'C', kind: 'CLONE', modelId: 'fish-audio/s2.1-pro', settings: {} },
    });
    await prisma.voiceReference.create({
      data: {
        profileId: c.id,
        storageKey: 'voices/sumiu.wav',
        originalName: 'x',
        mimeType: 'audio/wav',
        seconds: 2,
        size: 1,
        sha256: 'z',
      },
    });
    const g2 = await request(c.id, 'Oi', 'fish-audio/s2.1-pro');
    await mkGen().process(g2.id);
    expect(
      (await prisma.voiceGeneration.findUniqueOrThrow({ where: { id: g2.id } })).error,
    ).toMatch(/não está mais disponível/);
    expect(calls).toHaveLength(0);
  });

  it('texto só com pausas é recusado sem chamar o provedor', async () => {
    const g = await request((await preset()).id, '[pausa] [pausa longa]');
    await mkGen().process(g.id);
    expect((await prisma.voiceGeneration.findUniqueOrThrow({ where: { id: g.id } })).error).toMatch(
      /nada para falar/,
    );
    expect(calls).toHaveLength(0);
  });
});
