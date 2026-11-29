import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import sharp from 'sharp';
import type { PrismaClient } from '@multizap/database';
import type { StorageDriver } from '@multizap/storage';
import { HEARTBEAT_KEYS } from '@multizap/shared';
import type { GatewayClient } from '../src/lib/gateway';
import { InboxIngest } from '../../gateway/src/inbox/ingest';
import {
  authed,
  createAdmin,
  login,
  multipart,
  resetDb,
  setupTestApp,
  type Session,
} from './helpers';

let app: FastifyInstance;
let prisma: PrismaClient;
let redis: Redis;
let gateway: GatewayClient;
let storage: StorageDriver;
let ingest: InboxIngest;
let s: Session;
let A: string;
let convId: string;
const tmp = mkdtempSync(join(tmpdir(), 'mz-api-media-'));

beforeAll(async () => {
  ({ app, prisma, redis, gateway, storage } = await setupTestApp());
  ingest = new InboxIngest(prisma, null);
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  redis.disconnect();
});
beforeEach(async () => {
  await resetDb(prisma);
  await gateway.rawQueue.drain(true);
  await redis.set(HEARTBEAT_KEYS.gateway, '1', 'EX', 60);
  await createAdmin(prisma);
  s = await login(app);
  A = (
    await prisma.account.create({
      data: { name: 'Vendas', connectionType: 'WHATSAPP_WEB', status: 'CONNECTED' },
    })
  ).id;
  await ingest.ingest(
    A,
    [
      {
        id: 'in1',
        chatJid: '5511987654321@s.whatsapp.net',
        phoneE164: '+5511987654321',
        fromMe: false,
        timestamp: new Date(),
        type: 'text',
        text: 'Oi',
        pushName: 'Joana',
      },
    ],
    false,
  );
  convId = (await prisma.conversation.findFirstOrThrow()).id;
});

const audio = (name: string, args: string[]) => {
  const out = join(tmp, name);
  execFileSync(
    'ffmpeg',
    ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=2', ...args, out],
    { stdio: 'ignore' },
  );
  return readFileSync(out);
};
const png = () =>
  sharp({ create: { width: 40, height: 40, channels: 4, background: '#10b981' } })
    .png()
    .toBuffer();
const upload = (name: string, content: Buffer | string, kind: string) => {
  const m = multipart(name, content, { kind });
  return app.inject({
    method: 'POST',
    url: '/media/upload',
    headers: { ...authed(s), 'content-type': m.contentType },
    payload: m.body,
  });
};
const send = (payload: object) =>
  app.inject({
    method: 'POST',
    url: `/conversations/${convId}/messages`,
    headers: authed(s, true),
    payload,
  });

describe('upload de mídia', () => {
  it('converte MP3 em mensagem de voz OGG/Opus guardada no bucket', async () => {
    const r = await upload('musica final.mp3', audio('a.mp3', ['-c:a', 'libmp3lame']), 'voice');
    expect(r.statusCode).toBe(201);
    const media = r.json().media;
    expect(media).toMatchObject({ kind: 'VOICE', fileName: 'musica final.ogg' });
    expect(media.seconds).toBeGreaterThanOrEqual(2);
    expect(media.waveform).toHaveLength(64);
    const row = await prisma.mediaUpload.findUniqueOrThrow({ where: { id: media.id } });
    expect(row.storageKey).toMatch(/^media\/out\/.+\.ogg$/);
    expect(await storage.exists(row.storageKey)).toBe(true);
    const file = await app.inject({
      method: 'GET',
      url: `/media/${media.id}/file`,
      headers: authed(s),
    });
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toBe('audio/ogg');
    expect(file.rawPayload.subarray(0, 4).toString()).toBe('OggS');
  });

  it('aceita imagem e recusa arquivos inválidos com mensagem clara', async () => {
    expect((await upload('f.png', await png(), 'image')).statusCode).toBe(201);
    // extensão de imagem, conteúdo de texto
    const fake = await upload('f.png', 'isto não é imagem, é só texto qualquer', 'image');
    expect(fake.statusCode).toBe(415);
    expect(fake.json().error.message).toMatch(/não suportado/);
    // áudio corrompido com cabeçalho de MP3
    const bad = await upload(
      'x.mp3',
      Buffer.concat([Buffer.from('ID3'), Buffer.alloc(300, 9)]),
      'voice',
    );
    expect(bad.statusCode).toBe(422);
    expect((await upload('x.mp3', 'texto', 'voice')).statusCode).toBe(415);
    expect((await upload('x.png', await png(), 'outro')).statusCode).toBe(400);
  });

  it('exige autenticação', async () => {
    const m = multipart('a.png', await png(), { kind: 'image' });
    const r = await app.inject({
      method: 'POST',
      url: '/media/upload',
      headers: { 'content-type': m.contentType },
      payload: m.body,
    });
    expect(r.statusCode).toBe(401);
  });

  it('descartar um rascunho remove o arquivo do bucket', async () => {
    const id = (await upload('f.png', await png(), 'image')).json().media.id;
    const key = (await prisma.mediaUpload.findUniqueOrThrow({ where: { id } })).storageKey;
    const del = await app.inject({
      method: 'DELETE',
      url: `/media/${id}`,
      headers: authed(s, true),
    });
    expect(del.statusCode).toBe(204);
    expect(await storage.exists(key)).toBe(false);
  });
});

describe('envio pela Central', () => {
  it('imagem com legenda cria mensagem de imagem pendente e enfileira o envio', async () => {
    const id = (await upload('f.png', await png(), 'image')).json().media.id;
    const r = await send({ mediaId: id, text: 'Veja nosso catálogo' });
    expect(r.statusCode).toBe(202);
    expect(r.json().message).toMatchObject({
      type: 'image',
      body: 'Veja nosso catálogo',
      hasMedia: true,
      status: 'PENDING',
    });
    const m = await prisma.message.findUniqueOrThrow({ where: { id: r.json().message.id } });
    expect(m).toMatchObject({ type: 'image', mediaMime: 'image/png' });
    const jobs = (await gateway.rawQueue.getJobs(['waiting'])).map((j) => j.data);
    expect(jobs).toEqual([{ type: 'send-reply', accountId: A, messageId: m.id }]);
  });

  it('mensagem de voz entra como áudio, sem legenda, e não pode ser enviada duas vezes', async () => {
    const id = (await upload('v.wav', audio('v.wav', []), 'voice')).json().media.id;
    const r = await send({ mediaId: id, text: 'ignorado' });
    expect(r.statusCode).toBe(202);
    expect(r.json().message).toMatchObject({ type: 'audio', body: null, hasMedia: true });
    expect(r.json().message.mediaSeconds).toBeGreaterThanOrEqual(2);
    const again = await send({ mediaId: id });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('MEDIA_ALREADY_SENT');
    expect(await prisma.message.count({ where: { direction: 'OUTBOUND' } })).toBe(1);
  });

  it('envios simultâneos da mesma mídia geram uma única mensagem', async () => {
    const id = (await upload('v.wav', audio('v2.wav', []), 'voice')).json().media.id;
    const rs = await Promise.all([
      send({ mediaId: id }),
      send({ mediaId: id }),
      send({ mediaId: id }),
    ]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([202, 409, 409]);
  });

  it('texto continua funcionando e mensagem vazia continua recusada', async () => {
    expect((await send({ text: 'Olá' })).statusCode).toBe(202);
    expect((await send({ text: '   ' })).statusCode).toBe(400);
    expect((await send({})).statusCode).toBe(400);
  });

  it('mídia que sumiu do bucket avisa claramente e não cria mensagem', async () => {
    const id = (await upload('f.png', await png(), 'image')).json().media.id;
    const row = await prisma.mediaUpload.findUniqueOrThrow({ where: { id } });
    await storage.delete(row.storageKey);
    const r = await send({ mediaId: id });
    expect(r.statusCode).toBe(410);
    expect(await prisma.message.count({ where: { direction: 'OUTBOUND' } })).toBe(0);
  });
});

describe('download de áudio e mídia', () => {
  const dl = (id: string, q = '?download=1') =>
    app.inject({ method: 'GET', url: `/messages/${id}/media${q}`, headers: authed(s) });

  it('baixa áudio recebido e enviado, com nome seguro', async () => {
    await storage.put('media/in/rec.ogg', Buffer.from('OggSreceived'));
    const rec = await prisma.message.create({
      data: {
        accountId: A,
        conversationId: convId,
        providerMessageId: 'rec1',
        direction: 'INBOUND',
        type: 'audio',
        mediaKey: 'media/in/rec.ogg',
        status: 'RECEIVED',
        sentAt: new Date(),
      },
    });
    const r1 = await dl(rec.id);
    expect(r1.statusCode).toBe(200);
    expect(r1.headers['content-disposition']).toMatch(/^attachment; filename="audio-/);
    expect(r1.rawPayload.toString()).toBe('OggSreceived');

    const id = (await upload('v.wav', audio('d.wav', []), 'voice')).json().media.id;
    const sent = (await send({ mediaId: id })).json().message;
    const r2 = await dl(sent.id);
    expect(r2.statusCode).toBe(200);
    expect(r2.headers['content-type']).toBe('audio/ogg');
    expect(r2.headers['content-disposition']).toContain('filename="v.ogg"');
    expect(r2.rawPayload.subarray(0, 4).toString()).toBe('OggS');
    // sem download=1 toca inline (sem attachment)
    expect((await dl(sent.id, '')).headers['content-disposition']).toBeUndefined();
    // nenhum caminho interno é exposto
    expect(JSON.stringify(r2.headers)).not.toMatch(/media\/out|\/tmp/);
  });

  it('mídia antiga fora do bucket responde com mensagem clara (sem falsa transferência)', async () => {
    const m = await prisma.message.create({
      data: {
        accountId: A,
        conversationId: convId,
        providerMessageId: 'old1',
        direction: 'INBOUND',
        type: 'audio',
        mediaKey: 'media/in/apagado.ogg',
        status: 'RECEIVED',
        sentAt: new Date(),
      },
    });
    const r = await dl(m.id);
    expect(r.statusCode).toBe(410);
    expect(r.json().error.message).toMatch(/não está mais disponível/);
  });

  it('exige autenticação', async () => {
    const r = await app.inject({ method: 'GET', url: `/messages/${convId}/media?download=1` });
    expect(r.statusCode).toBe(401);
  });
});

describe('áudio gerado no Laboratório de Vozes', () => {
  async function generated() {
    const key = 'voices/gen/lab-test.wav';
    await storage.put(key, audio('lab.wav', []));
    return prisma.voiceGeneration.create({
      data: {
        name: 'Boas-vindas',
        modelId: 'google/gemini-3.8-flash-tts',
        status: 'DONE',
        storageKey: key,
        mimeType: 'audio/wav',
        format: 'wav',
        seconds: 2,
      },
    });
  }
  const prepare = (id: string) =>
    app.inject({ method: 'POST', url: `/voice/generations/${id}/media`, headers: authed(s, true) });

  it('é enviado pela Central como mensagem de voz, uma única vez', async () => {
    const g = await generated();
    const media = (await prepare(g.id)).json().media;
    const r = await send({ mediaId: media.id });
    expect(r.statusCode).toBe(202);
    expect(r.json().message).toMatchObject({ type: 'audio', hasMedia: true });
    const m = await prisma.message.findUniqueOrThrow({ where: { id: r.json().message.id } });
    expect(m).toMatchObject({ mediaMime: 'audio/ogg; codecs=opus', type: 'audio' });
    expect((await send({ mediaId: media.id })).statusCode).toBe(409);
    // preparar de novo gera uma mídia nova (a anterior já foi usada)
    const next = (await prepare(g.id)).json().media;
    expect(next.id).not.toBe(media.id);
    expect((await send({ mediaId: next.id })).statusCode).toBe(202);
  });

  it('pode ser usado numa campanha', async () => {
    const g = await generated();
    const media = (await prepare(g.id)).json().media;
    const r = await app.inject({
      method: 'POST',
      url: '/campaigns',
      headers: authed(s, true),
      payload: {
        name: 'Com áudio gerado',
        body: '',
        voiceId: media.id,
        accounts: [{ accountId: A, tagIds: [] }],
      },
    });
    expect(r.statusCode).toBe(201);
    expect(r.json().campaign.voice).toMatchObject({ id: media.id });
  });
});
