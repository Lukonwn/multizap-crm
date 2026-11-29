import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TTS_MODEL,
  OpenRouterClient,
  OpenRouterError,
  buildInstructions,
  contactWantsAudio,
  suspiciousSpeechLength,
  parseSpeechModels,
  pcmSampleRate,
  pickSpeechFormat,
  splitPauses,
} from '../src';

const catalog = JSON.parse(
  readFileSync(new URL('./fixtures/speech-models.json', import.meta.url), 'utf8'),
);
const models = parseSpeechModels(catalog);
const by = (id: string) => models.find((m) => m.id === id)!;

describe('catálogo de fala (dados reais da OpenRouter)', () => {
  it('o modelo padrão existe e NÃO é apresentado como clonador', () => {
    const g = by(DEFAULT_TTS_MODEL);
    expect(g.voices).toContain('Kore');
    expect(g.formats).toEqual(['pcm', 'wav']);
    expect(g.supportsInstructions).toBe(true);
    expect(g.cloning).toEqual({ supported: false, maxReferences: 0 });
    expect(g.speed).toBeNull();
    expect(pickSpeechFormat(g)).toBe('wav');
  });
  it('identifica clonagem e o limite de referências de cada modelo', () => {
    expect(by('bytedance-seed/seed-audio-1-0').cloning).toEqual({
      supported: true,
      maxReferences: 3,
    });
    expect(by('fish-audio/s2.1-pro').cloning).toEqual({ supported: true, maxReferences: 1 });
    expect(by('heygen/heygen-voice-1').cloning.maxReferences).toBe(1);
    expect(by('elevenlabs/eleven-v3').cloning.supported).toBe(false);
  });
  it('lê velocidade, vozes publicadas e formatos', () => {
    expect(by('elevenlabs/eleven-v3').speed).toMatchObject({ min: 0.7 });
    expect(by('fish-audio/s2.1-pro').voicesPublished).toBe(false);
    expect(pickSpeechFormat(by('fish-audio/s2.1-pro'))).toBe('mp3');
    expect(pickSpeechFormat(by('heygen/heygen-voice-1'))).toBe('pcm');
    expect(pcmSampleRate('heygen/heygen-voice-1')).toBe(44100);
    expect(pcmSampleRate('google/gemini-3.8-flash-tts')).toBe(24000);
  });
  it('ignora entradas inválidas', () => {
    expect(parseSpeechModels(null)).toEqual([]);
    expect(parseSpeechModels({ data: [{ id: 1 }, { id: 'x', output_modalities: [] }] })).toEqual(
      [],
    );
  });
});

describe('pausas viram silêncio real (nunca texto lido)', () => {
  it('divide nas marcações e converte a duração', () => {
    expect(splitPauses('Oi, tudo bem? [pausa curta] Passei aqui. [pausa longa] Até!')).toEqual([
      { type: 'speech', text: 'Oi, tudo bem?' },
      { type: 'pause', seconds: 0.4 },
      { type: 'speech', text: 'Passei aqui.' },
      { type: 'pause', seconds: 1.5 },
      { type: 'speech', text: 'Até!' },
    ]);
    expect(splitPauses('A [pausa] B')[1]).toEqual({ type: 'pause', seconds: 0.8 });
    expect(splitPauses('A [pausa média] B')[1]).toEqual({ type: 'pause', seconds: 0.8 });
    expect(splitPauses('A [pausa 1,5s] B')[1]).toEqual({ type: 'pause', seconds: 1.5 });
  });
  it('remove pausas nas pontas, junta repetidas e limita a 5 s', () => {
    expect(splitPauses('[pausa] Oi [pausa longa]')).toEqual([{ type: 'speech', text: 'Oi' }]);
    const r = splitPauses('A [pausa longa][pausa longa][pausa longa][pausa longa] B');
    expect(r[1]).toEqual({ type: 'pause', seconds: 5 });
    expect(splitPauses('Sem marcação')).toEqual([{ type: 'speech', text: 'Sem marcação' }]);
  });
});

describe('interpretação', () => {
  it('só gera instruções quando o modelo as aceita', () => {
    expect(
      buildInstructions(by(DEFAULT_TTS_MODEL), {
        style: 'sussurrada',
        custom: 'com sotaque paulista',
      }),
    ).toBe(
      'Português do Brasil, sotaque brasileiro. Fale sussurrando, em voz baixa e próxima. com sotaque paulista',
    );
    expect(buildInstructions(by('elevenlabs/eleven-v3'), { style: 'calma' })).toBeNull();
    // sem nada escolhido, o padrão é português do Brasil
    expect(buildInstructions(by(DEFAULT_TTS_MODEL), {})).toBe(
      'Português do Brasil, sotaque brasileiro.',
    );
    expect(buildInstructions(by(DEFAULT_TTS_MODEL), { accent: 'none' })).toBeNull();
    expect(buildInstructions(by(DEFAULT_TTS_MODEL), { accent: 'pt-PT' })).toMatch(
      /Português de Portugal/,
    );
  });
});

describe('cliente de fala', () => {
  const mk = (fetchImpl: typeof fetch) => new OpenRouterClient({ apiKey: 'sk-secret', fetchImpl });
  it('envia o corpo documentado e devolve áudio + id da geração', async () => {
    let captured: { url: string; body: Record<string, unknown> } | null = null;
    const c = mk((async (url: string, init: RequestInit) => {
      captured = { url, body: JSON.parse(init.body as string) };
      return new Response(Buffer.from('RIFFdata'), {
        headers: { 'content-type': 'audio/wav', 'x-generation-id': 'gen-tts-1' },
      });
    }) as unknown as typeof fetch);
    const r = await c.speech({
      model: 'google/gemini-3.8-flash-tts',
      input: 'Olá',
      format: 'wav',
      voice: 'Kore',
      instructions: 'Calma',
    });
    expect(captured!.url).toBe('https://openrouter.ai/api/v1/audio/speech');
    expect(captured!.body).toEqual({
      model: 'google/gemini-3.8-flash-tts',
      input: 'Olá',
      response_format: 'wav',
      voice: 'Kore',
      instructions: 'Calma',
    });
    expect(r.generationId).toBe('gen-tts-1');
    expect(r.audio.toString()).toBe('RIFFdata');
  });
  it('clonagem: input_references em base64 e sem voice', async () => {
    let body: Record<string, unknown> = {};
    const c = mk((async (_u: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return new Response(Buffer.from('ID3x'), { headers: { 'content-type': 'audio/mpeg' } });
    }) as unknown as typeof fetch);
    await c.speech({
      model: 'bytedance-seed/seed-audio-1-0',
      input: 'Oi',
      format: 'mp3',
      references: [
        { base64: 'QUJD', mimeType: 'audio/wav' },
        { base64: 'REVG', mimeType: 'audio/wav', transcript: 'texto' },
      ],
    });
    expect(body.voice).toBeUndefined();
    expect(body.input_references).toEqual([
      { type: 'input_audio', input_audio: { data: 'data:audio/wav;base64,QUJD' } },
      { type: 'input_audio', input_audio: { data: 'data:audio/wav;base64,REVG' } },
      { type: 'text', text: 'texto' },
    ]);
  });
  it('erros não vazam a chave e são classificados', async () => {
    const fail = (status: number, message: string) =>
      mk(
        (async () =>
          new Response(JSON.stringify({ error: { message } }), {
            status,
          })) as unknown as typeof fetch,
      );
    await expect(
      fail(401, 'bad sk-secret').speech({ model: 'm', input: 'x', format: 'mp3' }),
    ).rejects.toMatchObject({ code: 'INVALID_KEY' });
    await expect(
      fail(402, 'x').speech({ model: 'm', input: 'x', format: 'mp3' }),
    ).rejects.toMatchObject({
      code: 'NO_CREDITS',
    });
    const e = await fail(400, 'invalid sk-secret reference')
      .speech({ model: 'm', input: 'x', format: 'mp3' })
      .catch((x) => x);
    expect(e).toBeInstanceOf(OpenRouterError);
    expect(e.message).not.toContain('sk-secret');
    // 200 com JSON (sem áudio) é erro, nunca "sucesso" silencioso
    const j = mk(
      (async () =>
        new Response('{"x":1}', {
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
    );
    await expect(j.speech({ model: 'm', input: 'x', format: 'mp3' })).rejects.toBeInstanceOf(
      OpenRouterError,
    );
  });
  it('custo real vem de total_cost da geração', async () => {
    const c = mk((async (u: string) => {
      expect(u).toContain('/generation?id=gen-tts-1');
      return new Response(JSON.stringify({ data: { total_cost: 0.0015 } }));
    }) as unknown as typeof fetch);
    expect(await c.generationCost('gen-tts-1')).toBe(0.0015);
  });
});

describe('contato pediu áudio?', () => {
  it('reconhece pedidos de áudio e não confunde com conversa comum', () => {
    for (const t of [
      'Pode me mandar um áudio?',
      'manda um audio pf',
      'prefiro mensagem de voz',
      'fala comigo',
      'queria ouvir sua voz',
    ])
      expect(contactWantsAudio(t)).toBe(true);
    for (const t of ['Quanto custa o café?', 'Qual o horário?', 'Obrigado!'])
      expect(contactWantsAudio(t)).toBe(false);
  });
});

describe('proteção contra áudio que "enrola"', () => {
  it('aceita ritmos normais (com pausas) e acusa áudio muito mais longo que o texto', () => {
    const t = 'Caramba.. acabei de fazer um empréstimo nesse site e o dinheiro caiu na minha!'; // 78 caracteres
    expect(suspiciousSpeechLength(t, 6).suspicious).toBe(false);
    expect(suspiciousSpeechLength(t, 14).suspicious).toBe(false); // fala lenta
    expect(suspiciousSpeechLength(t, 48).suspicious).toBe(true); // o caso real: 48 s
    expect(suspiciousSpeechLength('Oi [pausa longa] tudo bem', 6).suspicious).toBe(false);
  });
});
