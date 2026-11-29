import type { FastifyInstance } from 'fastify';
import { OpenRouterClient, OpenRouterError } from '@multizap/ai';
import { AI_KEY_AAD } from '@multizap/shared';
import { AppError } from '../../lib/errors';

/** Cliente da OpenRouter com a chave cifrada salva em MultiZap AI → Configurações. */
export async function loadOpenRouterClient(app: FastifyInstance): Promise<OpenRouterClient> {
  const cred = await app.prisma.aiCredential.findUnique({ where: { provider: 'openrouter' } });
  if (!cred)
    throw new AppError(
      409,
      'AI_NOT_CONFIGURED',
      'Configure a chave da OpenRouter em MultiZap AI → Configurações.',
    );
  if (!app.cipher)
    throw new AppError(
      503,
      'AI_CIPHER_UNAVAILABLE',
      'O servidor não está configurado para ler a chave (CREDENTIALS_MASTER_KEY).',
    );
  let apiKey: string;
  try {
    apiKey = app.cipher.decrypt(Buffer.from(cred.keyEnc), AI_KEY_AAD).toString('utf8');
  } catch {
    throw new AppError(
      409,
      'AI_KEY_UNREADABLE',
      'A chave salva não pôde ser lida. Salve a chave da OpenRouter novamente.',
    );
  }
  return new OpenRouterClient({ apiKey, fetchImpl: app.aiFetch, appUrl: app.config.webOrigin });
}

/** Cliente sem chave: só serve para o catálogo público de modelos de fala. */
export function publicOpenRouterClient(app: FastifyInstance): OpenRouterClient {
  return new OpenRouterClient({ apiKey: '', fetchImpl: app.aiFetch });
}

export function openRouterFailure(err: unknown): never {
  if (err instanceof OpenRouterError)
    throw new AppError(502, `OPENROUTER_${err.code}`, err.message);
  throw err;
}
