import Fastify, { type FastifyInstance } from 'fastify';
import sensible from '@fastify/sensible';
import multipart from '@fastify/multipart';
import type { StorageDriver } from '@multizap/storage';
import type {
  CampaignQueue,
  GeneratorQueue,
  VoiceQueue,
  ImportQueue,
  KnowledgeQueue,
  SystemQueues,
  ToolQueue,
} from './lib/queues';
import { campaignRoutes } from './modules/campaigns/routes';
import { inboxRoutes } from './modules/inbox/routes';
import { reportRoutes } from './modules/reports/routes';
import { toolRoutes } from './modules/tools/routes';
import { assetRoutes } from './modules/assets/routes';
import { mediaRoutes } from './modules/media/routes';
import { voiceRoutes } from './modules/voice/routes';
import { contactRoutes } from './modules/contacts/routes';
import { importRoutes } from './modules/imports/routes';
import type { Redis } from 'ioredis';
import type { PrismaClient } from '@multizap/database';
import type { AppConfig } from './config';
import { AppError } from './lib/errors';
import securityPlugin from './plugins/security';
import authPlugin from './plugins/auth';
import { authRoutes } from './modules/auth/routes';
import { healthRoutes } from './modules/health/routes';
import { accountRoutes } from './modules/accounts/routes';
import { notificationRoutes } from './modules/notifications/routes';
import { dashboardRoutes } from './modules/dashboard/routes';
import { systemRoutes } from './modules/system/routes';
import { deviceContactRoutes } from './modules/device-contacts/routes';
import type { GatewayClient } from './lib/gateway';
import type { CredentialCipher } from '@multizap/shared/crypto';
import { aiRoutes } from './modules/ai/routes';
import { aiServiceRoutes } from './modules/ai/service-routes';
import { aiKnowledgeRoutes } from './modules/ai/knowledge-routes';
import { aiGeneratorRoutes } from './modules/ai/generator-routes';
import { aiDeliverableRoutes } from './modules/ai/deliverable-routes';
import { aiAnalyticsRoutes } from './modules/ai/analytics-routes';
import { paymentRoutes } from './modules/payments/routes';
import { flowRoutes } from './modules/flows/routes';
import { radarRoutes } from './modules/radar/routes';
import {
  AmploPayAdapter,
  PaymentEngine,
  registerAdapter,
  settleAiPayment,
} from '@multizap/payments';

declare module 'fastify' {
  interface FastifyInstance {
    prisma: PrismaClient;
    redis: Redis | null;
    config: AppConfig;
    gateway: GatewayClient | null;
    storage: StorageDriver | null;
    importQueue: ImportQueue | null;
    toolQueue: ToolQueue | null;
    knowledgeQueue: KnowledgeQueue | null;
    generatorQueue: GeneratorQueue | null;
    voiceQueue: VoiceQueue | null;
    campaignQueue: CampaignQueue | null;
    systemQueues: SystemQueues | null;
    /** Cifra das credenciais (chave da OpenRouter). Null sem CREDENTIALS_MASTER_KEY. */
    cipher: CredentialCipher | null;
    /** fetch usado nas chamadas à OpenRouter (injetável nos testes). */
    aiFetch: typeof fetch;
    /** Motor de pagamentos (null sem CREDENTIALS_MASTER_KEY). */
    payments: PaymentEngine | null;
  }
}

export interface BuildDeps {
  config: AppConfig;
  prisma: PrismaClient;
  redis: Redis | null;
  gateway?: GatewayClient | null;
  storage?: StorageDriver | null;
  importQueue?: ImportQueue | null;
  toolQueue?: ToolQueue | null;
  knowledgeQueue?: KnowledgeQueue | null;
  generatorQueue?: GeneratorQueue | null;
  voiceQueue?: VoiceQueue | null;
  campaignQueue?: CampaignQueue | null;
  systemQueues?: SystemQueues | null;
  cipher?: CredentialCipher | null;
  aiFetch?: typeof fetch;
  logger?: boolean;
}

export async function buildApp({
  config,
  prisma,
  redis,
  gateway = null,
  storage = null,
  importQueue = null,
  toolQueue = null,
  knowledgeQueue = null,
  generatorQueue = null,
  voiceQueue = null,
  campaignQueue = null,
  systemQueues = null,
  cipher = null,
  aiFetch = fetch,
  logger = true,
}: BuildDeps): Promise<FastifyInstance> {
  const app = Fastify({
    trustProxy: true,
    bodyLimit: 1_048_576,
    logger: logger
      ? {
          level: config.logLevel,
          redact: {
            paths: [
              'req.headers.cookie',
              'req.headers.authorization',
              'req.headers["x-csrf-token"]',
              'req.headers["x-internal-token"]',
              'res.headers["set-cookie"]',
            ],
            censor: '[redacted]',
          },
        }
      : false,
  });

  app.decorate('prisma', prisma);
  app.decorate('redis', redis);
  app.decorate('config', config);
  app.decorate('gateway', gateway);
  app.decorate('storage', storage);
  app.decorate('importQueue', importQueue);
  app.decorate('toolQueue', toolQueue);
  app.decorate('knowledgeQueue', knowledgeQueue);
  app.decorate('generatorQueue', generatorQueue);
  app.decorate('voiceQueue', voiceQueue);
  app.decorate('campaignQueue', campaignQueue);
  app.decorate('systemQueues', systemQueues);
  app.decorate('cipher', cipher);
  app.decorate('aiFetch', aiFetch);
  registerAdapter(new AmploPayAdapter());
  app.decorate(
    'payments',
    cipher
      ? new PaymentEngine({
          prisma,
          cipher,
          webhookBaseUrl: `${config.webOrigin.replace(/\/$/, '')}/api/webhooks/payments`,
          log: (msg, extra) => app.log.info({ ...extra }, msg),
        })
      : null,
  );

  // Pagamento confirmado/encerrado no gateway → atualiza o pedido do MultiZap AI e libera a entrega.
  app.payments?.onStatusChange(async ({ transaction }) => {
    await settleAiPayment(prisma, transaction, async (accountId, deliveryId) => {
      await app.gateway?.send({ type: 'send-delivery', accountId, deliveryId });
    }).catch((err) => app.log.error({ err: String(err) }, 'Falha ao liquidar pedido da IA'));
  });

  await app.register(sensible);
  await app.register(multipart, {
    limits: {
      fileSize: Math.max(config.maxImportBytes, config.maxAssetBytes),
      files: 1,
      fields: 5,
    },
  });
  await app.register(securityPlugin, { webOrigin: config.webOrigin });
  await app.register(authPlugin, { sessionIdleMs: config.sessionIdleMs });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({
        error: { code: err.code, message: err.message, ...(err.fields && { fields: err.fields }) },
      });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 429) {
      return reply.code(429).send({
        error: { code: 'RATE_LIMITED', message: 'Muitas requisições. Aguarde um instante.' },
      });
    }
    if (status && status >= 400 && status < 500) {
      return reply
        .code(status)
        .send({ error: { code: 'BAD_REQUEST', message: 'Requisição inválida.' } });
    }
    req.log.error({ err }, 'Erro não tratado');
    return reply
      .code(500)
      .send({ error: { code: 'INTERNAL_ERROR', message: 'Erro interno. Tente novamente.' } });
  });

  app.setNotFoundHandler((_req, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Rota não encontrada.' } }),
  );

  await app.register(healthRoutes);
  await app.register(authRoutes, {
    sessionTtlMs: config.sessionTtlMs,
    secureCookies: config.isProduction,
    loginRateLimitPerMinute: config.loginRateLimitPerMinute,
  });
  await app.register(accountRoutes);
  await app.register(notificationRoutes);
  await app.register(dashboardRoutes);
  await app.register(contactRoutes);
  await app.register(importRoutes);
  await app.register(toolRoutes);
  await app.register(assetRoutes);
  await app.register(mediaRoutes);
  await app.register(voiceRoutes);
  await app.register(campaignRoutes);
  await app.register(inboxRoutes);
  await app.register(reportRoutes);
  await app.register(systemRoutes);
  await app.register(deviceContactRoutes);
  await app.register(aiRoutes);
  await app.register(aiServiceRoutes);
  await app.register(aiKnowledgeRoutes);
  await app.register(aiGeneratorRoutes);
  await app.register(aiDeliverableRoutes);
  await app.register(aiAnalyticsRoutes);
  await app.register(paymentRoutes);
  await app.register(flowRoutes);
  await app.register(radarRoutes);

  return app;
}
