import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrisma, type PrismaClient } from '@multizap/database';
import { AI_KEY_AAD, type GatewayCommand } from '@multizap/shared';
import { CredentialCipher } from '@multizap/shared/crypto';
import { LocalStorage } from '@multizap/storage';
import { AiResponder } from '../src/ai/responder';
import { VoiceGenerator } from '../src/voice/generator';

const prisma: PrismaClient = createPrisma(process.env.TEST_DATABASE_URL!);
afterAll(() => prisma.$disconnect());
const cipher = new CredentialCipher(new Map([[1, randomBytes(32)]]), 1);
const catalog = readFileSync(
  new URL('../../../packages/ai/test/fixtures/speech-models.json', import.meta.url),
  'utf8',
);
const dir = mkdtempSync(join(tmpdir(), 'mz-avr-'));
const wav = (() => {
  const out = join(dir, 'seg.wav');
  execFileSync(
    'ffmpeg',
    ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=2', out],
    { stdio: 'ignore' },
  );
  return readFileSync(out);
})();

let sent: GatewayCommand[];
let speechCalls: number;
let speechStatus: number;
let storage: LocalStorage;

const fakeFetch = (async (url: string) => {
  const u = String(url);
  if (u.endsWith('/chat/completions'))
    return new Response(
      JSON.stringify({
        model: 'openai/gpt-4o-mini',
        choices: [{ message: { content: 'Claro! O café custa R$ 42.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0001 },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  if (u.endsWith('/audio/speech/models'))
    return new Response(catalog, { headers: { 'content-type': 'application/json' } });
  if (u.endsWith('/audio/speech')) {
    speechCalls++;
    if (speechStatus !== 200)
      return new Response(JSON.stringify({ error: { message: 'x' } }), { status: speechStatus });
    return new Response(wav, {
      headers: { 'content-type': 'audio/wav', 'x-generation-id': 'gen-9' },
    });
  }
  if (u.includes('/generation?id='))
    return new Response(JSON.stringify({ data: { total_cost: 0.002 } }));
  return new Response('{}', { status: 404 });
}) as unknown as typeof fetch;

const responder = () =>
  new AiResponder({
    prisma,
    cipher,
    storage,
    voice: new VoiceGenerator({ prisma, storage, cipher, fetchImpl: fakeFetch, costRetryMs: 0 }),
    gateway: { send: async (c) => void sent.push(c) },
    fetchImpl: fakeFetch,
    sleep: async () => undefined,
  });

async function setup(opts: {
  text?: string;
  mode?: 'AUTO' | 'REVIEW';
  voice?: boolean;
  voiceReplyMode?: 'NEVER' | 'ALWAYS' | 'ON_REQUEST';
  showRecording?: boolean;
  showTyping?: boolean;
}) {
  const acc = await prisma.account.create({
    data: { name: 'Loja', connectionType: 'WHATSAPP_WEB', status: 'CONNECTED' },
  });
  const conv = await prisma.conversation.create({
    data: {
      accountId: acc.id,
      remoteJid: '5511977776666@s.whatsapp.net',
      phoneE164: '+5511977776666',
      title: 'Cliente',
      lastMessageAt: new Date(),
    },
  });
  const msg = await prisma.message.create({
    data: {
      accountId: acc.id,
      conversationId: conv.id,
      providerMessageId: `in-${randomBytes(4).toString('hex')}`,
      direction: 'INBOUND',
      type: 'text',
      body: opts.text ?? 'Quanto custa o café?',
      status: 'RECEIVED',
      sentAt: new Date(),
    },
  });
  const profile = opts.voice
    ? await prisma.voiceProfile.create({
        data: {
          name: 'Kore',
          kind: 'PRESET',
          modelId: 'google/gemini-3.8-flash-tts',
          presetVoice: 'Kore',
          settings: {},
        },
      })
    : null;
  const persona = await prisma.aiPersona.create({ data: { name: 'Marina' } });
  const mode = opts.mode ?? 'AUTO';
  const agent = await prisma.aiAgent.create({
    data: {
      name: 'Atendente',
      personaId: persona.id,
      model: 'openai/gpt-4o-mini',
      mode,
      status: 'ACTIVE',
      minIntervalSeconds: 0,
      showTyping: opts.showTyping ?? true,
      showRecording: opts.showRecording ?? true,
      voiceProfileId: profile?.id ?? null,
      voiceReplyMode: opts.voiceReplyMode ?? 'NEVER',
    },
  });
  const version = await prisma.aiAgentVersion.create({
    data: {
      agentId: agent.id,
      number: 1,
      snapshot: {
        agent: {
          name: 'Atendente',
          model: 'openai/gpt-4o-mini',
          temperature: null,
          maxTokens: 400,
          instructions: null,
          memoryEnabled: true,
          mode,
        },
        persona: { name: 'Marina' },
      },
    },
  });
  await prisma.aiAgent.update({
    where: { id: agent.id },
    data: { publishedVersionId: version.id },
  });
  await prisma.aiAgentAccount.create({ data: { agentId: agent.id, accountId: acc.id } });
  const key = {
    keyEnc: new Uint8Array(cipher.encrypt('sk-or-test-1234567890', AI_KEY_AAD)),
    keyVersion: 1,
    keyLast4: '7890',
  };
  await prisma.aiCredential.upsert({
    where: { provider: 'openrouter' },
    create: { provider: 'openrouter', ...key },
    update: key,
  });
  return { accountId: acc.id, conversationId: conv.id, messageId: msg.id, agentId: agent.id };
}
const run = (c: { accountId: string; conversationId: string; messageId: string }) =>
  responder().handle(c);
const steps = () => sent.map((s) => (s.type === 'send-presence' ? s.state : s.type));

beforeEach(async () => {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(
    `TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} CASCADE`,
  );
  storage = new LocalStorage(mkdtempSync(join(tmpdir(), 'mz-avr-store-')));
  sent = [];
  speechCalls = 0;
  speechStatus = 200;
});

describe('resposta em áudio do agente', () => {
  it('gera o áudio com a voz vinculada, mostra "gravando áudio" só durante o preparo e envia mensagem de voz', async () => {
    const c = await setup({ voice: true, voiceReplyMode: 'ALWAYS' });
    expect(await run(c)).toMatchObject({ status: 'sent' });
    // digitando (gerar o texto) → gravando (gerar o áudio) → enviar → encerrar o indicador
    expect(steps()).toEqual(['composing', 'paused', 'recording', 'send-reply', 'paused']);
    const out = await prisma.message.findFirstOrThrow({
      where: { direction: 'OUTBOUND' },
      include: { aiLink: true },
    });
    expect(out).toMatchObject({
      type: 'audio',
      body: null,
      status: 'PENDING',
      mediaMime: 'audio/ogg; codecs=opus',
    });
    expect(out.aiLink).not.toBeNull();
    expect(out.mediaKey).toMatch(/^media\/out\/.+\.ogg$/);
    expect(await storage.exists(out.mediaKey!)).toBe(true);
    const g = await prisma.voiceGeneration.findFirstOrThrow();
    expect(g).toMatchObject({
      source: 'agent',
      status: 'DONE',
      agentId: c.agentId,
      text: 'Claro! O café custa R$ 42.',
    });
    expect(g.mediaUploadId).not.toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    expect(Number((await prisma.voiceGeneration.findFirstOrThrow()).costUsd)).toBeCloseTo(0.002, 6); // confirmado depois, sem atrasar o envio
    expect(speechCalls).toBe(1);
  });

  it('com a opção desligada não mostra "gravando áudio", mas ainda responde em áudio', async () => {
    const c = await setup({ voice: true, voiceReplyMode: 'ALWAYS', showRecording: false });
    await run(c);
    expect(steps()).toEqual(['composing', 'paused', 'send-reply']);
    expect((await prisma.message.findFirstOrThrow({ where: { direction: 'OUTBOUND' } })).type).toBe(
      'audio',
    );
  });

  it('as duas opções são independentes: sem "digitando", ainda mostra "gravando áudio"', async () => {
    const c = await setup({ voice: true, voiceReplyMode: 'ALWAYS', showTyping: false });
    await run(c);
    expect(steps()).toEqual(['recording', 'send-reply', 'paused']);
  });

  it('resposta só em texto nunca mostra "gravando áudio"', async () => {
    const c = await setup({ voice: true, voiceReplyMode: 'NEVER' });
    await run(c);
    expect(steps()).toEqual(['composing', 'paused', 'send-reply']);
    expect((await prisma.message.findFirstOrThrow({ where: { direction: 'OUTBOUND' } })).type).toBe(
      'text',
    );
    expect(speechCalls).toBe(0);
    // agente sem voz também
    const c2 = await setup({ voiceReplyMode: 'NEVER' });
    sent = [];
    await run(c2);
    expect(steps()).not.toContain('recording');
  });

  it('"só quando o contato pedir áudio" olha o que o contato escreveu', async () => {
    const plain = await setup({ voice: true, voiceReplyMode: 'ON_REQUEST' });
    await run(plain);
    expect(steps()).not.toContain('recording');
    expect((await prisma.message.findFirstOrThrow({ where: { direction: 'OUTBOUND' } })).type).toBe(
      'text',
    );
    await truncate();
    sent = [];
    const asked = await setup({
      voice: true,
      voiceReplyMode: 'ON_REQUEST',
      text: 'Pode me mandar um áudio explicando?',
    });
    await run(asked);
    expect(steps()).toContain('recording');
    expect((await prisma.message.findFirstOrThrow({ where: { direction: 'OUTBOUND' } })).type).toBe(
      'audio',
    );
  });

  it('se a geração falhar, responde em texto e encerra o indicador de gravação', async () => {
    speechStatus = 402;
    const c = await setup({ voice: true, voiceReplyMode: 'ALWAYS' });
    expect(await run(c)).toMatchObject({ status: 'sent' });
    expect(steps()).toEqual(['composing', 'paused', 'recording', 'paused', 'send-reply']);
    const out = await prisma.message.findFirstOrThrow({ where: { direction: 'OUTBOUND' } });
    expect(out).toMatchObject({ type: 'text', body: 'Claro! O café custa R$ 42.' });
    expect((await prisma.voiceGeneration.findFirstOrThrow()).status).toBe('FAILED');
    expect(
      await prisma.aiAgentEvent.count({
        where: { message: { contains: 'Resposta em áudio não gerada' } },
      }),
    ).toBe(1);
  });

  it('modo revisão continua gerando rascunho de texto (sem áudio nem indicador)', async () => {
    const c = await setup({ voice: true, voiceReplyMode: 'ALWAYS', mode: 'REVIEW' });
    expect(await run(c)).toMatchObject({ status: 'drafted' });
    expect(sent).toEqual([]);
    expect(speechCalls).toBe(0);
  });

  it('o mesmo pedido não gera o áudio duas vezes', async () => {
    const c = await setup({ voice: true, voiceReplyMode: 'ALWAYS' });
    await run(c);
    const again = await run(c);
    expect(speechCalls).toBe(1);
    expect(again.status).toBe('skipped');
    expect(await prisma.message.count({ where: { direction: 'OUTBOUND' } })).toBe(1);
  });
});

async function truncate() {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(
    `TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} CASCADE`,
  );
}
