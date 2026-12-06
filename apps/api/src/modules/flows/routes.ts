import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '@multizap/database';
import { FlowError, FlowRunner } from '@multizap/flows';
import {
  emptyGraph,
  flowGraphSchema,
  flowNormalize,
  readGraph,
  validateGraph,
  type FlowGraph,
} from '@multizap/shared';
import { AppError } from '../../lib/errors';
import { parse } from '../../lib/validate';
import { audit } from '../audit/service';

const idParams = z.object({ id: z.string().uuid('Identificador inválido.') });

const keywords = z
  .array(z.string().trim().min(2, 'Palavra-chave muito curta.').max(60))
  .max(20, 'No máximo 20 palavras-chave.')
  .transform((v) => [...new Set(v.map(flowNormalize).filter(Boolean))]);

const flowInput = z.object({
  name: z.string().trim().min(2, 'Informe um nome.').max(100),
  description: z.string().trim().max(400).nullish(),
  triggerType: z.enum(['KEYWORD', 'MANUAL', 'ANY']).default('KEYWORD'),
  keywords: keywords.default([]),
  accountId: z.string().uuid().nullish(),
  definition: flowGraphSchema.default(emptyGraph()),
});

const flowUpdate = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  description: z.string().trim().max(400).nullish(),
  triggerType: z.enum(['KEYWORD', 'MANUAL', 'ANY']).optional(),
  keywords: keywords.optional(),
  accountId: z.string().uuid().nullish(),
  definition: flowGraphSchema.optional(),
});

const STATUS_CODE: Record<string, number> = {
  NOT_FOUND: 404,
  BUSY: 409,
  NOT_ACTIVE: 409,
  ACCOUNT: 422,
  INVALID: 422,
};

function wrap(e: unknown): never {
  if (e instanceof FlowError)
    throw new AppError(STATUS_CODE[e.code] ?? 422, `FLOW_${e.code}`, e.message);
  throw e;
}

function toDTO(f: {
  id: string;
  name: string;
  description: string | null;
  status: string;
  triggerType: string;
  keywords: string[];
  accountId: string | null;
  definition: unknown;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}) {
  const { graph: def, legacy } = readGraph(f.definition);
  return {
    id: f.id,
    name: f.name,
    description: f.description,
    status: f.status,
    triggerType: f.triggerType,
    keywords: f.keywords,
    accountId: f.accountId,
    definition: def,
    legacy,
    problems: legacy
      ? [{ nodeId: null, message: 'Fluxo no formato antigo: refaça no editor visual.' }]
      : validateGraph(def),
    version: f.version,
    createdAt: f.createdAt.toISOString(),
    updatedAt: f.updatedAt.toISOString(),
  };
}

export async function flowRoutes(app: FastifyInstance) {
  const { prisma } = app;
  const auth = { preHandler: app.requireAuth };
  const actor = (req: FastifyRequest) => req.auth!.user;
  // Só cria e cancela execuções; quem executa os passos é o worker.
  const runner = new FlowRunner({
    prisma,
    payments: null,
    sender: {
      sendText: async () => undefined,
      sendImage: async () => undefined,
      sendMedia: async () => undefined,
      presence: async () => undefined,
    },
  });
  const load = async (id: string) => {
    const f = await prisma.flow.findUnique({ where: { id } });
    if (!f) throw new AppError(404, 'FLOW_NOT_FOUND', 'Fluxo não encontrado.');
    return f;
  };
  const assertAccount = async (accountId?: string | null) => {
    if (accountId && !(await prisma.account.findUnique({ where: { id: accountId } })))
      throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'Instância não encontrada.');
  };

  app.get('/flows', auth, async () => {
    const [flows, counts] = await Promise.all([
      prisma.flow.findMany({ orderBy: { createdAt: 'desc' } }),
      prisma.flowRun.groupBy({ by: ['flowId', 'status'], _count: { _all: true } }),
    ]);
    return {
      items: flows.map((f) => ({
        ...toDTO(f),
        runs: Object.fromEntries(
          counts.filter((c) => c.flowId === f.id).map((c) => [c.status, c._count._all]),
        ),
      })),
    };
  });

  app.get('/flows/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    return { flow: toDTO(await load(id)) };
  });

  app.post('/flows', auth, async (req, reply) => {
    const input = parse(flowInput, req.body);
    await assertAccount(input.accountId);
    const f = await prisma.flow.create({
      data: {
        name: input.name,
        description: input.description ?? null,
        triggerType: input.triggerType,
        keywords: input.keywords,
        accountId: input.accountId ?? null,
        definition: input.definition as Prisma.InputJsonValue,
      },
    });
    await audit(prisma, req, {
      action: 'flows.created',
      actorId: actor(req).id,
      entityType: 'flow',
      entityId: f.id,
    });
    return reply.code(201).send({ flow: toDTO(f) });
  });

  app.patch('/flows/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const patch = parse(flowUpdate, req.body);
    const cur = await load(id);
    await assertAccount(patch.accountId);
    const def = (patch.definition ?? readGraph(cur.definition).graph) as FlowGraph;
    const triggerType = patch.triggerType ?? cur.triggerType;
    const kw = patch.keywords ?? cur.keywords;
    // Fluxo ativo precisa continuar válido: editar não pode quebrar o que está no ar.
    if (cur.status === 'ACTIVE') {
      const problems = validateGraph(def);
      if (problems.length)
        throw new AppError(422, 'FLOW_INVALID', problems[0]!.message, {
          definition: problems.map((p) => p.message),
        });
      if (triggerType === 'KEYWORD' && !kw.length)
        throw new AppError(
          422,
          'FLOW_INVALID',
          'Fluxo ativo com gatilho de palavra-chave precisa de palavras-chave.',
        );
    }
    const f = await prisma.flow.update({
      where: { id },
      data: {
        ...(patch.name !== undefined && { name: patch.name }),
        ...(patch.description !== undefined && { description: patch.description ?? null }),
        ...(patch.triggerType !== undefined && { triggerType: patch.triggerType }),
        ...(patch.keywords !== undefined && { keywords: patch.keywords }),
        ...(patch.accountId !== undefined && { accountId: patch.accountId ?? null }),
        ...(patch.definition !== undefined && {
          definition: patch.definition as Prisma.InputJsonValue,
          version: { increment: 1 },
        }),
      },
    });
    await audit(prisma, req, {
      action: 'flows.updated',
      actorId: actor(req).id,
      entityType: 'flow',
      entityId: id,
      details: { fields: Object.keys(patch) },
    });
    return { flow: toDTO(f) };
  });

  app.post('/flows/:id/status', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const { status } = parse(z.object({ status: z.enum(['DRAFT', 'ACTIVE', 'PAUSED']) }), req.body);
    const cur = await load(id);
    if (status === 'ACTIVE') {
      const dto = toDTO(cur);
      if (dto.problems.length)
        throw new AppError(422, 'FLOW_INVALID', dto.problems[0]!.message, {
          definition: dto.problems.map((p) => p.message),
        });
      if (cur.triggerType === 'KEYWORD' && !cur.keywords.length)
        throw new AppError(
          422,
          'FLOW_INVALID',
          'Defina a palavra-chave que inicia o fluxo (engrenagem ⚙ no topo → Configurações do fluxo), salve e ative de novo.',
        );
      const assetIds = [
        ...new Set(
          readGraph(cur.definition).graph.nodes.flatMap((n) => {
            const a = (n.data as { assetId?: unknown }).assetId;
            return typeof a === 'string' ? [a] : [];
          }),
        ),
      ];
      if (assetIds.length) {
        const found = await prisma.asset.count({ where: { id: { in: assetIds } } });
        if (found !== assetIds.length)
          throw new AppError(
            422,
            'FLOW_INVALID',
            'Um arquivo usado no fluxo não existe mais na biblioteca.',
          );
      }
    }
    const f = await prisma.flow.update({ where: { id }, data: { status } });
    await audit(prisma, req, {
      action: 'flows.status',
      actorId: actor(req).id,
      entityType: 'flow',
      entityId: id,
      details: { status },
    });
    return { flow: toDTO(f) };
  });

  app.delete('/flows/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    await load(id);
    if (await prisma.flowRun.count({ where: { flowId: id } }))
      throw new AppError(
        409,
        'FLOW_HAS_RUNS',
        'Este fluxo já tem execuções registradas. Pause-o em vez de excluir.',
      );
    await prisma.flow.delete({ where: { id } });
    await audit(prisma, req, {
      action: 'flows.deleted',
      actorId: actor(req).id,
      entityType: 'flow',
      entityId: id,
    });
    return { ok: true };
  });

  /** "Desempenho": quantas execuções passaram por cada bloco e quantas falharam. */
  app.get('/flows/:id/stats', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    await load(id);
    const [runs, rows] = await Promise.all([
      prisma.flowRun.groupBy({ by: ['status'], where: { flowId: id }, _count: { _all: true } }),
      prisma.$queryRaw<{ node: string | null; outcome: string; n: bigint }[]>`
        SELECT s.details->>'nodeId' AS node, s.outcome, COUNT(DISTINCT s.run_id) AS n
        FROM flow_run_steps s JOIN flow_runs r ON r.id = s.run_id
        WHERE r.flow_id = ${id}::uuid AND s.details ? 'nodeId'
        GROUP BY 1, 2`,
    ]);
    const nodes: Record<string, { reached: number; waiting: number; errors: number }> = {};
    for (const r of rows) {
      if (!r.node) continue;
      const e = (nodes[r.node] ??= { reached: 0, waiting: 0, errors: 0 });
      const n = Number(r.n);
      e.reached += n;
      if (r.outcome === 'error') e.errors += n;
    }
    // "Aguardando" = execuções paradas hoje em cada bloco.
    const active = await prisma.flowRun.findMany({
      where: { flowId: id, status: 'WAITING' },
      select: { pc: true, program: true },
    });
    for (const r of active) {
      const node = (r.program as { id: string }[])[r.pc]?.id;
      if (node) (nodes[node] ??= { reached: 0, waiting: 0, errors: 0 }).waiting++;
    }
    return {
      runs: Object.fromEntries(runs.map((c) => [c.status, c._count._all])),
      nodes,
    };
  });

  // ─── Execuções ─────────────────────────────────────────────────────────

  app.post('/flows/:id/start', auth, async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const { conversationId } = parse(z.object({ conversationId: z.string().uuid() }), req.body);
    const run = await (async () => {
      try {
        return await runner.createRun(id, conversationId, 'manual');
      } catch (e) {
        return wrap(e);
      }
    })();
    await audit(prisma, req, {
      action: 'flows.started',
      actorId: actor(req).id,
      entityType: 'flow_run',
      entityId: run.id,
    });
    // O worker pega a execução em poucos segundos.
    return reply.code(202).send({ runId: run.id });
  });

  const runsQuery = z.object({
    flowId: z.string().uuid().optional(),
    conversationId: z.string().uuid().optional(),
    status: z.enum(['RUNNING', 'WAITING', 'COMPLETED', 'FAILED', 'CANCELED']).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  });

  app.get('/flow-runs', auth, async (req) => {
    const q = parse(runsQuery, req.query);
    const rows = await prisma.flowRun.findMany({
      where: {
        ...(q.flowId && { flowId: q.flowId }),
        ...(q.conversationId && { conversationId: q.conversationId }),
        ...(q.status && { status: q.status }),
      },
      include: {
        flow: { select: { name: true } },
      },
      orderBy: { startedAt: 'desc' },
      take: q.limit,
    });
    const convs = await prisma.conversation.findMany({
      where: { id: { in: rows.map((r) => r.conversationId) } },
      select: { id: true, title: true, phoneE164: true },
    });
    return {
      items: rows.map((r) => {
        const c = convs.find((x) => x.id === r.conversationId);
        return {
          id: r.id,
          flowId: r.flowId,
          flowName: r.flow.name,
          conversationId: r.conversationId,
          contact: c?.title ?? c?.phoneE164 ?? null,
          status: r.status,
          waitKind: r.waitKind,
          waitUntil: r.waitUntil?.toISOString() ?? null,
          error: r.error,
          startedBy: r.startedBy,
          startedAt: r.startedAt.toISOString(),
          finishedAt: r.finishedAt?.toISOString() ?? null,
        };
      }),
    };
  });

  app.get('/flow-runs/:id', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const run = await prisma.flowRun.findUnique({
      where: { id },
      include: { steps: { orderBy: { createdAt: 'asc' } }, flow: { select: { name: true } } },
    });
    if (!run) throw new AppError(404, 'FLOW_RUN_NOT_FOUND', 'Execução não encontrada.');
    const ctx = (run.context ?? {}) as Record<string, unknown>;
    return {
      run: {
        id: run.id,
        flowName: run.flow.name,
        status: run.status,
        waitKind: run.waitKind,
        error: run.error,
        startedAt: run.startedAt.toISOString(),
        finishedAt: run.finishedAt?.toISOString() ?? null,
        // Só variáveis amigáveis: nada de IDs internos.
        variables: Object.fromEntries(
          Object.entries(ctx).filter(([k]) => !k.startsWith('_') && k !== 'transacao'),
        ),
        transactionId: typeof ctx.transacao === 'string' ? ctx.transacao : null,
      },
      steps: run.steps.map((s) => ({
        id: s.id,
        pc: s.pc,
        type: s.type,
        outcome: s.outcome,
        details: s.details,
        createdAt: s.createdAt.toISOString(),
      })),
    };
  });

  app.post('/flow-runs/:id/cancel', auth, async (req) => {
    const { id } = parse(idParams, req.params);
    const ok = await runner.cancel(id);
    if (!ok) throw new AppError(409, 'FLOW_RUN_CLOSED', 'Esta execução já terminou.');
    await audit(prisma, req, {
      action: 'flows.run_canceled',
      actorId: actor(req).id,
      entityType: 'flow_run',
      entityId: id,
    });
    return { ok: true };
  });
}
