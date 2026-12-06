import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { Queue, Worker } from 'bullmq';
import pino from 'pino';
import { getPrisma, notify, recordSystemEvent, resolveNotifications } from '@multizap/database';
import {
  AI_DEBOUNCE_MS,
  AI_QUEUE,
  GATEWAY_QUEUE,
  HEARTBEAT_KEYS,
  type AiInboundJob,
  type GatewayCommand,
} from '@multizap/shared';
import { cipherFromEnv } from '@multizap/shared/crypto';
import { onShutdown, startHealthServer, startHeartbeat } from '@multizap/shared/runtime';
import { DbAuthStore } from './whatsapp/auth-store';
import { BaileysFactory } from './whatsapp/baileys-factory';
import { WaVersionProvider } from './whatsapp/wa-version';
import { LockManager } from './session/lock';
import { SessionManager } from './session/manager';
import { handleCommand } from './commands';
import { CampaignSender } from './campaigns/sender';
import { InboxIngest } from './inbox/ingest';
import { ReplySender } from './inbox/reply-sender';
import { DeliverySender } from './inbox/delivery-sender';
import { RadarPublisher } from './radar/publisher';
import { PhotoSync } from './inbox/photo-sync';
import { AppStateMonitor } from './whatsapp/app-state-monitor';
import { storageFromEnv } from '@multizap/storage';

/**
 * multizap-gateway — dono das conexões WhatsApp (dispositivos conectados).
 * Restaura todas as sessões pareadas ao iniciar e executa os comandos da API.
 */
const redisUrl = process.env.REDIS_URL;
if (!redisUrl) throw new Error('REDIS_URL não configurada.');

const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: 'multizap-gateway' },
});
// A biblioteca registra a sincronização da agenda em nível "info": o monitor lê essas linhas
// (e as transforma em eventos do System Health), mas só repassa ao log o nível configurado.
const baileysLevel = process.env.BAILEYS_LOG_LEVEL ?? 'warn';
const appState = new AppStateMonitor((e) => {
  void (async () => {
    const acc = await prisma.account.findUnique({
      where: { id: e.accountId },
      select: { name: true },
    });
    await recordSystemEvent(prisma, {
      source: 'gateway',
      level: e.level,
      type: `app_state_${e.kind}`,
      message: `Agenda (${acc?.name ?? e.accountId}): ${e.text}`,
    });
  })();
}, pino.levels.values[baileysLevel] ?? 40);
const baileysLogger = pino(
  {
    level: (pino.levels.values[baileysLevel] ?? 40) < 30 ? baileysLevel : 'info',
    base: { service: 'baileys' },
  },
  appState.stream(),
);
const log = (msg: string, extra: Record<string, unknown> = {}) => logger.info(extra, msg);

const prisma = getPrisma();
const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
redis.on('error', (err) => logger.warn({ err: err.message }, 'Redis'));

await prisma.$queryRaw`SELECT 1`;

const store = new DbAuthStore(prisma, cipherFromEnv());
const factory = new BaileysFactory(
  store,
  baileysLogger,
  process.env.GATEWAY_BROWSER_NAME || 'Chrome',
  appState,
  new WaVersionProvider({
    bundled: [2, 3000, 1043857760],
    override: process.env.WA_VERSION,
    log,
  }),
);
const locks = new LockManager(redis, `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`);
// Armazenamento (imagens de campanhas e mídias recebidas). Opcional: sem ele, só texto.
let storage = null;
try {
  storage = storageFromEnv();
} catch (err) {
  logger.warn(
    { err: (err as Error).message },
    'Armazenamento indisponível: imagens não serão enviadas nem armazenadas',
  );
}
// MultiZap AI: cada mensagem nova de contato vira um job (com espera para juntar mensagens em
// sequência) somente se a instância tiver um agente ativo. O worker é quem responde.
const aiQueue = new Queue<AiInboundJob>(AI_QUEUE, {
  connection: redis.duplicate(),
  prefix: process.env.BULLMQ_PREFIX || 'bull',
  defaultJobOptions: { removeOnComplete: 500, removeOnFail: 500, attempts: 1 },
});
aiQueue.on('error', (err) => logger.warn({ err: err.message }, 'Fila da IA'));
const ingest = new InboxIngest(prisma, storage, log, async (m) => {
  const active = await prisma.aiAgentAccount.findFirst({
    where: { accountId: m.accountId, agent: { status: 'ACTIVE' } },
    select: { id: true },
  });
  if (!active) {
    // Sem agente de IA, a mensagem ainda interessa se houver fluxo ativo para esta instância.
    const flow = await prisma.flow.findFirst({
      where: { status: 'ACTIVE', OR: [{ accountId: null }, { accountId: m.accountId }] },
      select: { id: true },
    });
    const running = await prisma.flowRun.findFirst({
      where: { conversationId: m.conversationId, status: { in: ['RUNNING', 'WAITING'] } },
      select: { id: true },
    });
    if (!flow && !running) return;
  }
  await aiQueue.add('inbound', m, { jobId: `ai-${m.messageId}`, delay: AI_DEBOUNCE_MS });
});
const manager = new SessionManager(prisma, redis, factory, store, locks, {
  log,
  onMessages: (accountId, messages, historical) => ingest.ingest(accountId, messages, historical),
  onIdentities: async (accountId, items) => {
    const changed = await ingest.identities.apply(accountId, items);
    if (items.length >= 3) {
      const acc = await prisma.account.findUnique({
        where: { id: accountId },
        select: { name: true },
      });
      await recordSystemEvent(prisma, {
        source: 'gateway',
        level: 'info',
        type: 'contacts_received',
        message: `Agenda (${acc?.name ?? accountId}): o WhatsApp entregou ${items.length} contatos (${changed} novos ou atualizados).`,
      });
    }
  },
  onHistory: async (accountId, h) => {
    const acc = await prisma.account.findUnique({
      where: { id: accountId },
      select: { name: true },
    });
    await recordSystemEvent(prisma, {
      source: 'gateway',
      level: 'info',
      type: 'history_received',
      message: `Sincronização do WhatsApp (${acc?.name ?? accountId}): ${h.chats} conversas, ${h.messages} mensagens, ${h.contacts} contatos e ${h.lidMappings} correspondências de LID${h.progress !== null ? ` (progresso ${h.progress}%)` : ''}.`,
    });
  },
});
// Fotos de perfil das conversas existentes (devagar, poucas por vez).
const stopPhotos = storage ? new PhotoSync(prisma, storage, manager, log).start() : () => undefined;
const replies = new ReplySender(prisma, storage, manager, log);
const deliveries = new DeliverySender(prisma, storage, manager, log);
const radarPublisher = new RadarPublisher(prisma, manager, log);
const sender = new CampaignSender(prisma, storage, manager, log);
const interrupted = await sender.recoverInterrupted();
if (interrupted) log('Envios interrompidos marcados para conferência', { interrupted });

locks.startRenewal((accountId) => manager.onLockLost(accountId));
await manager.reconcile();
const reconcileTimer = setInterval(() => {
  manager.reconcile().catch((err: unknown) => logger.error({ err }, 'Falha no reconcile'));
}, 30_000);
reconcileTimer.unref();

const worker = new Worker<GatewayCommand>(
  GATEWAY_QUEUE,
  async (job) => {
    log('Comando recebido', { type: job.data.type, accountId: job.data.accountId });
    await handleCommand(manager, sender, job.data, replies, deliveries, radarPublisher);
  },
  { connection: redis.duplicate(), concurrency: 5, prefix: process.env.BULLMQ_PREFIX || 'bull' },
);
worker.on('failed', (job, err) => {
  logger.error({ err: err.message, type: job?.data.type }, 'Comando falhou');
  void recordSystemEvent(prisma, {
    source: 'gateway',
    level: 'error',
    type: 'command_failed',
    message: `Comando "${job?.data.type ?? '?'}" falhou: ${err.message}`,
  });
});

// O worker vigia o gateway; o gateway vigia o worker (cada um notifica a falha do outro).
const startedAt = Date.now();
let workerMissingSince: number | null = null;
const watchTimer = setInterval(async () => {
  const alive = await redis.get(HEARTBEAT_KEYS.worker).catch(() => null);
  if (alive) {
    workerMissingSince = null;
    await resolveNotifications(prisma, 'worker:down');
    return;
  }
  workerMissingSince ??= Math.max(Date.now(), startedAt);
  if (Date.now() - workerMissingSince < 2 * 60_000) return;
  await notify(prisma, {
    severity: 'ERROR',
    category: 'PROCESSING',
    title: 'Worker sem resposta',
    message:
      'O serviço de processamento não envia sinal há mais de 2 minutos. Importações, ferramentas, agendamentos e backups estão parados.',
    dedupeKey: 'worker:down',
  });
}, 60_000);
watchTimer.unref();

const stopHeartbeat = startHeartbeat(redis, HEARTBEAT_KEYS.gateway, () => ({
  sessions: manager.activeCount,
}));
const health = process.env.PORT
  ? startHealthServer(Number(process.env.PORT), () => redis.status === 'ready', 'multizap-gateway')
  : null;
log('Gateway pronto', { owner: locks.ownerId });

onShutdown(async () => {
  clearInterval(reconcileTimer);
  clearInterval(watchTimer);
  stopPhotos();
  stopHeartbeat();
  await worker.close();
  await aiQueue.close();
  // Encerra sockets SEM logout: as sessões são restauradas na próxima inicialização.
  await manager.shutdown();
  health?.close();
  await prisma.$disconnect();
  redis.disconnect();
}, log);
