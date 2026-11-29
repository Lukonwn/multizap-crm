import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { PrismaClient } from '@multizap/database';
import type { StorageDriver } from '@multizap/storage';
import { VOICE_AUTHORIZATION_TEXT } from '@multizap/shared';
import type { VoiceQueue } from '../src/lib/queues';
import { authed, createAdmin, login, resetDb, setupTestApp, type Session } from './helpers';

const catalog = readFileSync(
  new URL('../../../packages/ai/test/fixtures/speech-models.json', import.meta.url),
  'utf8',
);
let catalogCalls = 0;
const fakeFetch = (async (url: string) => {
  if (String(url).endsWith('/audio/speech/models')) {
    catalogCalls++;
    return new Response(catalog, { headers: { 'content-type': 'application/json' } });
  }
  if (String(url).includes('/generation?id=')) {
    return String(url).includes('gen-miss')
      ? new Response('{}', { status: 404 })
      : new Response(JSON.stringify({ data: { total_cost: 0.003 } }));
  }
  return new Response('{}', { status: 404 });
}) as unknown as typeof fetch;

let app: FastifyInstance;
let prisma: PrismaClient;
let redis: Redis;
let storage: StorageDriver;
let voiceQueue: VoiceQueue;
let s: Session;
const dir = mkdtempSync(join(tmpdir(), 'mz-voice-api-'));

beforeAll(async () => {
  ({ app, prisma, redis, storage, voiceQueue } = await setupTestApp({}, { aiFetch: fakeFetch }));
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  redis.disconnect();
});
beforeEach(async () => {
  await resetDb(prisma);
  await redis.del('multizap:voice:speech-models');
  await voiceQueue.queue.drain(true);
  catalogCalls = 0;
  await createAdmin(prisma);
  s = await login(app);
});

const req = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: authed(s, method !== 'GET'), payload });

const tone = (name: string, seconds: number, freq = 300) => {
  const out = join(dir, name);
  execFileSync(
    'ffmpeg',
    ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${seconds}`, out],
    { stdio: 'ignore' },
  );
  return readFileSync(out);
};
const multi = (files: { name: string; data: Buffer }[]) => {
  const boundary = '----mzvoice' + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  for (const f of files)
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${f.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      ),
      f.data,
      Buffer.from('\r\n'),
    );
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
};
const upload = (id: string, files: { name: string; data: Buffer }[]) => {
  const m = multi(files);
  return app.inject({
    method: 'POST',
    url: `/voice/profiles/${id}/references`,
    headers: { ...authed(s), 'content-type': m.contentType },
    payload: m.body,
  });
};
const clone = (over: object = {}) => ({
  name: 'Voz da Ana',
  kind: 'CLONE',
  modelId: 'bytedance-seed/seed-audio-1-0',
  voiceOwner: 'Ana Souza',
  authorizationAccepted: true,
  ...over,
});

describe('modelos de fala', () => {
  it('lista o catálogo com capacidades reais e usa o Gemini 3.8 Flash TTS como padrão', async () => {
    const r = (await req('GET', '/voice/models')).json();
    const g = r.models.find((m: { id: string }) => m.id === 'google/gemini-3.8-flash-tts');
    expect(g.cloning.supported).toBe(false);
    expect(r.defaults.tts).toBe('google/gemini-3.8-flash-tts');
    expect(r.defaults.clone).toBe('fish-audio/s2.1-pro');
    expect(r.conversion.available).toBe(false);
    expect(r.conversion.reason).toMatch(/voz para voz/);
    await req('GET', '/voice/models');
    expect(catalogCalls).toBe(1); // cache
  });
  it('troca os padrões só por modelos válidos e confirma o suporte a clonagem', async () => {
    expect(
      (
        await req('PUT', '/voice/defaults', {
          tts: 'elevenlabs/eleven-v3',
          clone: 'bytedance-seed/seed-audio-1-0',
        })
      ).json().defaults,
    ).toEqual({ tts: 'elevenlabs/eleven-v3', clone: 'bytedance-seed/seed-audio-1-0' });
    expect(
      (await req('PUT', '/voice/defaults', { tts: 'x/inexistente', clone: null })).statusCode,
    ).toBe(400);
    expect(
      (await req('PUT', '/voice/defaults', { tts: null, clone: 'google/gemini-3.8-flash-tts' }))
        .statusCode,
    ).toBe(400);
  });
  it('exige login', async () => {
    expect((await app.inject({ method: 'GET', url: '/voice/models' })).statusCode).toBe(401);
  });
});

describe('perfis de voz', () => {
  it('clonagem exige confirmação de autorização e dono da voz', async () => {
    const r = await req('POST', '/voice/profiles', clone({ authorizationAccepted: false }));
    expect(r.statusCode).toBe(400);
    expect(r.json().error.fields.authorizationAccepted).toBeDefined();
    expect(
      (await req('POST', '/voice/profiles', clone({ voiceOwner: undefined }))).statusCode,
    ).toBe(400);
    const ok = await req('POST', '/voice/profiles', clone());
    expect(ok.statusCode).toBe(201);
    const row = await prisma.voiceProfile.findFirstOrThrow();
    expect(row.authorizationText).toBe(VOICE_AUTHORIZATION_TEXT);
    expect(row.authorizedAt).not.toBeNull();
    expect(ok.json().profile).toMatchObject({ status: 'NEEDS_REFERENCE', voiceOwner: 'Ana Souza' });
    expect(await prisma.auditLog.count({ where: { action: 'voice.profile_created' } })).toBe(1);
  });
  it('recusa clonagem em modelo que não clona (Gemini) e voz pronta inexistente', async () => {
    const r = await req(
      'POST',
      '/voice/profiles',
      clone({ modelId: 'google/gemini-3.8-flash-tts' }),
    );
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('MODEL_CANNOT_CLONE');
    const preset = {
      name: 'Kore',
      kind: 'PRESET',
      modelId: 'google/gemini-3.8-flash-tts',
      presetVoice: 'Kore',
      style: 'calma',
    };
    const ok = await req('POST', '/voice/profiles', preset);
    expect(ok.statusCode).toBe(201);
    expect(ok.json().profile).toMatchObject({
      status: 'READY',
      style: 'calma',
      presetVoice: 'Kore',
    });
    expect(
      (await req('POST', '/voice/profiles', { ...preset, presetVoice: 'Inexistente' })).statusCode,
    ).toBe(400);
  });
  it('edita, duplica e exclui (referências somem do bucket e do banco)', async () => {
    const id = (await req('POST', '/voice/profiles', clone())).json().profile.id;
    expect((await upload(id, [{ name: 'a.wav', data: tone('a.wav', 6) }])).statusCode).toBe(201);
    const keys = (await prisma.voiceReference.findMany()).map((r) => r.storageKey);
    const edited = await req('PATCH', `/voice/profiles/${id}`, {
      name: 'Ana (vendas)',
      style: 'acolhedora',
    });
    expect(edited.json().profile).toMatchObject({ name: 'Ana (vendas)', style: 'acolhedora' });
    const dup = (await req('POST', `/voice/profiles/${id}/duplicate`)).json().profile;
    expect(dup.name).toBe('Ana (vendas) (cópia)');
    expect(dup.references).toHaveLength(1);
    const dupKey = (await prisma.voiceReference.findFirstOrThrow({ where: { profileId: dup.id } }))
      .storageKey;
    expect(dupKey).not.toBe(keys[0]);
    expect((await req('DELETE', `/voice/profiles/${id}`)).statusCode).toBe(200);
    expect(await storage.exists(keys[0]!)).toBe(false);
    expect(await storage.exists(dupKey)).toBe(true); // a cópia é independente
    expect(await prisma.voiceReference.count({ where: { profileId: id } })).toBe(0);
    expect((await req('GET', `/voice/profiles/${id}`)).statusCode).toBe(404);
  });
});

describe('referências de áudio', () => {
  it('aceita várias gravações de uma vez e informa o que não pôde ser usado', async () => {
    const id = (
      await req('POST', '/voice/profiles', clone({ modelId: 'fish-audio/s2.1-pro' }))
    ).json().profile.id;
    const r = await upload(id, [
      { name: 'um.wav', data: tone('1.wav', 6, 300) },
      { name: 'dois.mp3', data: tone('2.mp3', 6, 400) },
      { name: 'texto.mp3', data: Buffer.from('isto não é áudio '.repeat(8)) },
      { name: 'tres.wav', data: tone('3.wav', 6, 500) },
      { name: 'repetido.wav', data: tone('3.wav', 6, 500) },
    ]);
    expect(r.statusCode).toBe(201);
    const body = r.json();
    // mesmo com modelo de 1 clipe: todas ficam guardadas e serão juntadas na geração
    expect(body.profile.references.map((x: { originalName: string }) => x.originalName)).toEqual([
      'um.wav',
      'dois.mp3',
      'tres.wav',
    ]);
    expect(body.rejected.map((x: { name: string }) => x.name)).toEqual([
      'texto.mp3',
      'repetido.wav',
    ]);
    expect(body.rejected[0].error).toMatch(/não suportado/);
    expect(body.rejected[1].error).toMatch(/já foi adicionada/);
    expect(body.profile).toMatchObject({
      status: 'READY',
      totalReferenceSeconds: 18,
      usedReferenceSeconds: 18.6,
    });
    expect(body.profile.references.every((x: { use: string }) => x.use === 'full')).toBe(true);
  });
  it('o tempo máximo da referência é ajustável por modelo e corta o excedente', async () => {
    const id = (await req('POST', '/voice/profiles', clone())).json().profile.id;
    await upload(id, [
      { name: 'a.wav', data: tone('ba.wav', 8, 300) },
      { name: 'b.wav', data: tone('bb.wav', 8, 400) },
      { name: 'c.wav', data: tone('bc.wav', 8, 500) },
    ]);
    const set = await req('PUT', '/voice/model-settings', {
      modelId: 'bytedance-seed/seed-audio-1-0',
      maxReferenceSeconds: 12,
    });
    expect(set.statusCode).toBe(200);
    const p = (await req('GET', `/voice/profiles/${id}`)).json().profile;
    expect(p.maxReferenceSeconds).toBe(12);
    expect(p.references.map((x: { use: string }) => x.use)).toEqual(['full', 'partial', 'unused']);
    expect(p.usedReferenceSeconds).toBe(12);
    expect(p.totalReferenceSeconds).toBe(24);
    expect(
      (
        await req('PUT', '/voice/model-settings', {
          modelId: 'bytedance-seed/seed-audio-1-0',
          maxReferenceSeconds: 900,
        })
      ).statusCode,
    ).toBe(400);
  });
  it('aceita gravação longa (até 5 min) e recusa acima disso', async () => {
    const id = (await req('POST', '/voice/profiles', clone())).json().profile.id;
    expect(
      (await upload(id, [{ name: 'longa.wav', data: tone('longa.wav', 200) }])).statusCode,
    ).toBe(201);
    const r = await upload(id, [{ name: 'enorme.mp3', data: tone('enorme.mp3', 320, 700) }]);
    expect(r.json().rejected[0].error).toMatch(/limite de 300 segundos/);
  });
  it('toca a referência, remove individualmente e mostra aviso de áudio curto', async () => {
    const id = (await req('POST', '/voice/profiles', clone())).json().profile.id;
    const r = await upload(id, [{ name: 'curta.wav', data: tone('curta.wav', 2) }]);
    const ref = r.json().profile.references[0];
    expect(Object.values(r.json().warnings).flat().join(' ')).toMatch(/curta/);
    const file = await app.inject({
      method: 'GET',
      url: `/voice/references/${ref.id}/file`,
      headers: authed(s),
    });
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toBe('audio/wav');
    expect(file.rawPayload.subarray(0, 4).toString()).toBe('RIFF');
    expect(
      (await app.inject({ method: 'GET', url: `/voice/references/${ref.id}/file` })).statusCode,
    ).toBe(401);
    const del = await req('DELETE', `/voice/profiles/${id}/references/${ref.id}`);
    expect(del.json().profile).toMatchObject({ references: [], status: 'NEEDS_REFERENCE' });
  });
  it('perfil de voz pronta não aceita referências', async () => {
    const id = (
      await req('POST', '/voice/profiles', {
        name: 'Kore',
        kind: 'PRESET',
        modelId: 'google/gemini-3.8-flash-tts',
        presetVoice: 'Kore',
      })
    ).json().profile.id;
    expect((await upload(id, [{ name: 'a.wav', data: tone('p.wav', 6) }])).statusCode).toBe(400);
  });
});

describe('conversão de voz', () => {
  it('não é simulada: responde que não há provedor compatível', async () => {
    const r = await req('POST', '/voice/conversions', {});
    expect(r.statusCode).toBe(501);
    expect(r.json().error.code).toBe('VOICE_CONVERSION_UNAVAILABLE');
  });
});

describe('geração de áudio (API)', () => {
  const preset = async () =>
    (
      await req('POST', '/voice/profiles', {
        name: 'Kore',
        kind: 'PRESET',
        modelId: 'google/gemini-3.8-flash-tts',
        presetVoice: 'Kore',
      })
    ).json().profile.id as string;
  const markDone = async (id: string) => {
    const g = await prisma.voiceGeneration.findUniqueOrThrow({ where: { id } });
    const key = `voices/gen/${id}.wav`;
    await storage.put(key, tone(`done-${id}.wav`, 2));
    await prisma.voiceGeneration.update({
      where: { id },
      data: {
        status: 'DONE',
        storageKey: key,
        mimeType: 'audio/wav',
        format: 'wav',
        seconds: 2,
        size: 1,
        completedAt: new Date(),
      },
    });
    return g;
  };

  it('enfileira a geração sem bloquear e não duplica o mesmo pedido repetido', async () => {
    const profileId = await preset();
    const r = await req('POST', '/voice/generate', {
      profileId,
      text: 'Oi! [pausa curta] Tudo bem?',
      style: 'calma',
    });
    expect(r.statusCode).toBe(202);
    expect(r.json().generation).toMatchObject({
      status: 'QUEUED',
      inputChars: 27,
      profileName: 'Kore',
    });
    const again = await req('POST', '/voice/generate', {
      profileId,
      text: 'Oi! [pausa curta] Tudo bem?',
      style: 'calma',
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().duplicate).toBe(true);
    expect(await prisma.voiceGeneration.count()).toBe(1);
    const jobs = (await voiceQueue.queue.getJobs(['waiting'])).map((j) => j.data);
    expect(jobs).toEqual([{ generationId: r.json().generation.id }]);
    expect((await prisma.voiceGeneration.findFirstOrThrow()).options).toMatchObject({
      style: 'calma',
    });
  });

  it('recusa texto vazio, voz sem referência e perfil inexistente', async () => {
    const profileId = await preset();
    expect((await req('POST', '/voice/generate', { profileId, text: '   ' })).statusCode).toBe(400);
    const clone = (
      await req('POST', '/voice/profiles', {
        name: 'Ana',
        kind: 'CLONE',
        modelId: 'bytedance-seed/seed-audio-1-0',
        voiceOwner: 'Ana',
        authorizationAccepted: true,
      })
    ).json().profile.id;
    const r = await req('POST', '/voice/generate', { profileId: clone, text: 'Oi' });
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe('VOICE_NOT_READY');
    expect(
      (await req('POST', '/voice/generate', { profileId: crypto.randomUUID(), text: 'Oi' }))
        .statusCode,
    ).toBe(404);
  });

  it('amostra de voz e nova tentativa só para gerações com erro', async () => {
    const profileId = await preset();
    const sample = await req('POST', `/voice/profiles/${profileId}/test`);
    expect(sample.statusCode).toBe(202);
    expect(sample.json().generation).toMatchObject({ source: 'sample', name: 'Amostra' });
    const id = sample.json().generation.id;
    expect((await req('POST', `/voice/generations/${id}/retry`)).statusCode).toBe(409);
    await prisma.voiceGeneration.update({
      where: { id },
      data: { status: 'FAILED', error: 'x', attempts: 1 },
    });
    const retry = await req('POST', `/voice/generations/${id}/retry`);
    expect(retry.statusCode).toBe(202);
    expect(retry.json().generation.status).toBe('QUEUED');
    expect((await voiceQueue.queue.getJobs(['waiting'])).length).toBe(2);
    expect((await req('POST', `/voice/generations/${id}/retry`)).statusCode).toBe(409); // sem duplicar
  });

  it('biblioteca: lista, filtra, renomeia, baixa em vários formatos reais e exclui', async () => {
    const profileId = await preset();
    const id = (
      await req('POST', '/voice/generate', { profileId, text: 'Texto da novidade' })
    ).json().generation.id;
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/voice/generations/${id}/file`,
          headers: authed(s),
        })
      ).statusCode,
    ).toBe(409);
    await markDone(id);
    const list = (await req('GET', '/voice/generations?status=DONE&q=novidade')).json();
    expect(list.total).toBe(1);
    expect(
      (await req('PATCH', `/voice/generations/${id}`, { name: 'Boas-vindas' })).json().generation
        .name,
    ).toBe('Boas-vindas');
    const get = (fmt: string, dl = '') =>
      app.inject({
        method: 'GET',
        url: `/voice/generations/${id}/file?format=${fmt}${dl}`,
        headers: authed(s),
      });
    const mp3 = await get('mp3', '&download=1');
    expect(mp3.headers['content-type']).toBe('audio/mpeg');
    expect(mp3.headers['content-disposition']).toContain('Boas-vindas.mp3');
    expect(mp3.rawPayload.subarray(0, 3).toString()).toMatch(/ID3|\xff/);
    expect((await get('wav')).rawPayload.subarray(0, 4).toString()).toBe('RIFF');
    expect((await get('ogg')).rawPayload.subarray(0, 4).toString()).toBe('OggS');
    expect((await get('pcm')).rawPayload.length).toBeGreaterThan(24000 * 2 * 1.5);
    expect((await get('flac')).statusCode).toBe(400);
    expect(
      (await app.inject({ method: 'GET', url: `/voice/generations/${id}/file` })).statusCode,
    ).toBe(401);
    const key = (await prisma.voiceGeneration.findUniqueOrThrow({ where: { id } })).storageKey!;
    expect((await req('DELETE', `/voice/generations/${id}`)).statusCode).toBe(200);
    expect(await storage.exists(key)).toBe(false);
  });

  it('áudio vira mensagem de voz OGG/Opus real e é reaproveitado até ser enviado', async () => {
    const profileId = await preset();
    const id = (await req('POST', '/voice/generate', { profileId, text: 'Oi' })).json().generation
      .id;
    await markDone(id);
    const first = await req('POST', `/voice/generations/${id}/media`);
    expect(first.statusCode).toBe(201);
    expect(first.json().media).toMatchObject({ kind: 'VOICE', mimeType: 'audio/ogg; codecs=opus' });
    expect(first.json().media.waveform).toHaveLength(64);
    const file = await app.inject({
      method: 'GET',
      url: `/media/${first.json().media.id}/file`,
      headers: authed(s),
    });
    expect(file.rawPayload.subarray(0, 4).toString()).toBe('OggS');
    const again = await req('POST', `/voice/generations/${id}/media`);
    expect(again.statusCode).toBe(200);
    expect(again.json().media.id).toBe(first.json().media.id);
  });

  it('excluir a voz mantém os áudios gerados, a menos que se peça para apagá-los', async () => {
    const profileId = await preset();
    const id = (await req('POST', '/voice/generate', { profileId, text: 'Oi' })).json().generation
      .id;
    await markDone(id);
    await req('DELETE', `/voice/profiles/${profileId}`);
    const kept = await prisma.voiceGeneration.findUniqueOrThrow({ where: { id } });
    expect(kept.profileId).toBeNull();
    expect(await storage.exists(kept.storageKey!)).toBe(true);
    const p2 = await preset();
    const id2 = (await req('POST', '/voice/generate', { profileId: p2, text: 'Outro' })).json()
      .generation.id;
    await markDone(id2);
    const key2 = (await prisma.voiceGeneration.findUniqueOrThrow({ where: { id: id2 } }))
      .storageKey!;
    await req('DELETE', `/voice/profiles/${p2}?generations=delete`);
    expect(await prisma.voiceGeneration.count({ where: { id: id2 } })).toBe(0);
    expect(await storage.exists(key2)).toBe(false);
  });
});

describe('configurações de voz dos agentes', () => {
  async function agent() {
    const persona = await prisma.aiPersona.create({ data: { name: 'Marina' } });
    return prisma.aiAgent.create({
      data: { name: 'Atendente', personaId: persona.id, model: 'openai/gpt-4o-mini' },
    });
  }
  const preset = async () =>
    (
      await req('POST', '/voice/profiles', {
        name: 'Kore',
        kind: 'PRESET',
        modelId: 'google/gemini-3.8-flash-tts',
        presetVoice: 'Kore',
      })
    ).json().profile.id as string;

  it('"gravando áudio" vem ligado nos agentes (existentes e novos) e é independente de "digitando"', async () => {
    const a = await agent();
    const got = (await req('GET', `/ai/agents/${a.id}`)).json().agent;
    expect(got).toMatchObject({
      showTyping: true,
      showRecording: true,
      voiceProfileId: null,
      voiceReplyMode: 'NEVER',
    });
    const off = await req('PATCH', `/ai/agents/${a.id}`, { showRecording: false });
    expect(off.json().agent).toMatchObject({ showRecording: false, showTyping: true });
    const typingOff = await req('PATCH', `/ai/agents/${a.id}`, {
      showTyping: false,
      showRecording: true,
    });
    expect(typingOff.json().agent).toMatchObject({ showRecording: true, showTyping: false });
    // outro agente não é afetado
    const b = await agent();
    expect((await req('GET', `/ai/agents/${b.id}`)).json().agent.showRecording).toBe(true);
  });

  it('vincula a voz, exige voz para responder em áudio e a exclusão da voz solta o vínculo', async () => {
    const a = await agent();
    expect(
      (await req('PATCH', `/ai/agents/${a.id}`, { voiceReplyMode: 'ALWAYS' })).statusCode,
    ).toBe(400);
    const voiceId = await preset();
    expect(
      (await req('PATCH', `/ai/agents/${a.id}`, { voiceProfileId: crypto.randomUUID() }))
        .statusCode,
    ).toBe(400);
    const ok = await req('PATCH', `/ai/agents/${a.id}`, {
      voiceProfileId: voiceId,
      voiceReplyMode: 'ON_REQUEST',
    });
    expect(ok.json().agent).toMatchObject({
      voiceProfileId: voiceId,
      voiceProfileName: 'Kore',
      voiceReplyMode: 'ON_REQUEST',
    });
    // a mesma voz serve vários agentes
    const b = await agent();
    expect(
      (
        await req('PATCH', `/ai/agents/${b.id}`, {
          voiceProfileId: voiceId,
          voiceReplyMode: 'ALWAYS',
        })
      ).statusCode,
    ).toBe(200);
    expect((await req('GET', `/voice/profiles/${voiceId}`)).json().profile.agentCount).toBe(2);
    await req('DELETE', `/voice/profiles/${voiceId}`);
    const after = await prisma.aiAgent.findUniqueOrThrow({ where: { id: a.id } });
    expect(after.voiceProfileId).toBeNull();
  });
});

describe('consumo e custos', () => {
  async function seed() {
    const p = await prisma.voiceProfile.create({
      data: {
        name: 'Kore',
        kind: 'PRESET',
        modelId: 'google/gemini-3.8-flash-tts',
        presetVoice: 'Kore',
        settings: {},
      },
    });
    const base = { profileId: p.id, modelId: 'google/gemini-3.8-flash-tts', inputChars: 100 };
    await prisma.voiceGeneration.create({
      data: {
        ...base,
        name: 'a',
        status: 'DONE',
        costUsd: 0.01,
        costConfirmed: true,
        providerGenerationId: 'gen-a',
      },
    });
    await prisma.voiceGeneration.create({
      data: {
        ...base,
        name: 'b',
        status: 'DONE',
        providerGenerationId: 'gen-b',
        options: { generationIds: ['gen-b'] },
      },
    });
    await prisma.voiceGeneration.create({
      data: {
        ...base,
        name: 'c',
        status: 'DONE',
        providerGenerationId: 'gen-miss',
        options: { generationIds: ['gen-miss'] },
      },
    });
    await prisma.voiceGeneration.create({
      data: { ...base, name: 'd', status: 'FAILED', error: 'Sem créditos' },
    });
    await prisma.voiceGeneration.create({
      data: {
        ...base,
        name: 'antiga',
        status: 'DONE',
        costUsd: 5,
        costConfirmed: true,
        createdAt: new Date(Date.now() - 60 * 86_400_000),
      },
    });
  }

  it('soma só o custo confirmado, mostra falhas e não estima o que a OpenRouter não informou', async () => {
    await seed();
    const r = (await req('GET', '/voice/costs?days=30')).json();
    expect(r.total).toMatchObject({ generations: 4, failed: 1, chars: 400, unconfirmed: 2 });
    expect(r.total.costUsd).toBeCloseTo(0.01, 6); // a geração antiga (fora do período) não entra
    expect(r.byModel[0]).toMatchObject({
      modelId: 'google/gemini-3.8-flash-tts',
      modelName: 'Google: Gemini 3.8 Flash TTS',
    });
    expect(r.byVoice[0]).toMatchObject({ name: 'Kore', generations: 4 });
    expect(r.byDay).toHaveLength(1);
    expect(r.failures[0]).toMatchObject({ name: 'd', error: 'Sem créditos' });
    expect(r.requests).toHaveLength(4);
    expect(r.note).toMatch(/nada é estimado/);
    expect((await req('GET', '/voice/costs?days=90')).json().total.generations).toBe(5);
  });

  it('confirma custos pendentes pelos identificadores de geração da OpenRouter', async () => {
    await seed();
    await req('PUT', '/ai/settings', { apiKey: 'sk-or-v1-1234567890abcdef' });
    const r = (await req('POST', '/voice/costs/refresh')).json();
    expect(r).toEqual({ checked: 2, confirmed: 1 }); // gen-miss ainda sem custo: continua pendente
    const total = (await req('GET', '/voice/costs?days=30')).json().total;
    expect(total.costUsd).toBeCloseTo(0.013, 6);
    expect(total.unconfirmed).toBe(1);
  });
});
