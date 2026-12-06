import { notify, type FlowRun, type Prisma, type PrismaClient } from '@multizap/database';
import {
  runCreateChargeBlock,
  runReleaseContentBlock,
  runSendPaymentBlock,
  runWaitForPaymentBlock,
  type PaymentEngine,
  type PaymentSender,
} from '@multizap/payments';
import {
  compileGraph,
  matchesKeyword,
  readGraph,
  renderFlowText,
  validateGraph,
  type Instruction,
} from '@multizap/shared';

export type MediaKind = 'image' | 'video' | 'audio' | 'document';

/** Quem entrega as mensagens do fluxo (no MultiZap: o mesmo envio da Central/gateway). */
export interface FlowSender extends PaymentSender {
  /** Envia um arquivo da biblioteca. */
  sendMedia?(
    conversationId: string,
    media: { assetId: string; kind: MediaKind; caption: string },
  ): Promise<void>;
  /** "Digitando…" / "Gravando áudio…". */
  presence?(conversationId: string, state: 'composing' | 'recording' | 'paused'): Promise<void>;
}

export interface RunnerDeps {
  prisma: PrismaClient;
  payments: PaymentEngine | null;
  sender: FlowSender;
  /** E-mail usado quando o passo não informa um (a AmploPay exige). */
  defaultCustomerEmail?: string;
  now?: () => Date;
  /** Sorteio do Randomizer (0 ≤ n < 1). Injetável para testes. */
  random?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export class FlowError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Ctx = Record<string, string | number | null>;
const ACTIVE: ('RUNNING' | 'WAITING')[] = ['RUNNING', 'WAITING'];
const LOCK_MS = 90_000;
const MAX_STEPS_PER_ADVANCE = 200;
/** Gatilho "qualquer mensagem": o mesmo contato só reinicia o fluxo depois disso. */
const ANY_COOLDOWN_MS = 24 * 3600_000;

const brl = (cents: number) =>
  (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/**
 * Executor de fluxos. A execução vive no banco (índice da instrução + variáveis), então sobrevive a reinício:
 * esperas por resposta, prazo ou pagamento retomam por evento ou pelo `tick`. Só um processo avança uma
 * execução por vez (reserva curta). Mensagens do fluxo e liberação de conteúdo seguem as regras do módulo
 * de pagamentos: nada é liberado antes de o pagamento estar confirmado.
 */
export class FlowRunner {
  constructor(private readonly d: RunnerDeps) {}

  private get prisma() {
    return this.d.prisma;
  }
  private now() {
    return (this.d.now ?? (() => new Date()))();
  }
  private log(msg: string, extra?: Record<string, unknown>) {
    this.d.log?.(msg, extra);
  }

  // ─── Início ───────────────────────────────────────────────────────────────

  /** Cria a execução (sem executar). Um contato só tem uma execução ativa por vez. */
  async createRun(flowId: string, conversationId: string, startedBy: 'keyword' | 'manual') {
    const flow = await this.prisma.flow.findUnique({ where: { id: flowId } });
    if (!flow) throw new FlowError('NOT_FOUND', 'Fluxo não encontrado.');
    if (flow.status !== 'ACTIVE')
      throw new FlowError('NOT_ACTIVE', 'O fluxo precisa estar ativo para iniciar.');
    const { graph, legacy } = readGraph(flow.definition);
    if (legacy) throw new FlowError('INVALID', 'Fluxo no formato antigo: refaça no editor visual.');
    const problems = validateGraph(graph);
    if (problems.length) throw new FlowError('INVALID', problems[0]!.message);
    const conv = await this.prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!conv) throw new FlowError('NOT_FOUND', 'Conversa não encontrada.');
    if (flow.accountId && flow.accountId !== conv.accountId)
      throw new FlowError('ACCOUNT', 'Este fluxo não vale para a instância desta conversa.');

    return this.prisma.$transaction(async (tx) => {
      // Trava a conversa para duas partidas simultâneas não criarem duas execuções.
      await tx.$queryRaw`SELECT id FROM conversations WHERE id = ${conversationId}::uuid FOR UPDATE`;
      const open = await tx.flowRun.findFirst({
        where: { conversationId, status: { in: ACTIVE } },
      });
      if (open) throw new FlowError('BUSY', 'Esta conversa já tem um fluxo em andamento.');
      return tx.flowRun.create({
        data: {
          flowId: flow.id,
          flowVersion: flow.version,
          program: compileGraph(graph) as unknown as Prisma.InputJsonValue,
          conversationId,
          accountId: conv.accountId,
          startedBy,
          context: { nome: conv.title ?? '', telefone: conv.phoneE164 ?? '' },
        },
      });
    });
  }

  async cancel(runId: string, reason = 'Cancelado pelo administrador.') {
    const r = await this.prisma.flowRun.updateMany({
      where: { id: runId, status: { in: ACTIVE } },
      data: { status: 'CANCELED', error: reason, finishedAt: this.now(), lockedUntil: null },
    });
    return r.count === 1;
  }

  // ─── Mensagem recebida ────────────────────────────────────────────────────

  /**
   * 'consumed': o fluxo cuidou da mensagem (a IA não deve responder). 'ignored': nenhum fluxo se aplica.
   * Com execução ativa: resposta esperada é guardada e o fluxo continua; qualquer outra mensagem é
   * absorvida (o contato está dentro de um fluxo, a IA não interrompe).
   */
  async handleInbound(input: {
    conversationId: string;
    accountId: string;
    text: string | null;
  }): Promise<'consumed' | 'ignored'> {
    const run = await this.prisma.flowRun.findFirst({
      where: { conversationId: input.conversationId, status: { in: ACTIVE } },
    });
    if (run) {
      if (run.status === 'WAITING' && run.waitKind === 'reply' && input.text?.trim()) {
        const ctx = (run.context ?? {}) as Ctx;
        const key = String(ctx._ask ?? 'resposta');
        const claimed = await this.prisma.flowRun.updateMany({
          where: {
            id: run.id,
            status: 'WAITING',
            waitKind: 'reply',
            waitUntil: { gt: this.now() },
          },
          data: {
            waitUntil: this.now(),
            context: {
              ...ctx,
              _replied: 1,
              [key]: input.text.trim().slice(0, 500),
              resposta: input.text.trim().slice(0, 500),
            },
          },
        });
        if (claimed.count === 1) await this.advance(run.id);
      }
      return 'consumed';
    }
    const flows = await this.prisma.flow.findMany({
      where: {
        status: 'ACTIVE',
        triggerType: { in: ['KEYWORD', 'ANY'] },
        OR: [{ accountId: null }, { accountId: input.accountId }],
      },
      orderBy: { createdAt: 'asc' },
    });
    // Palavra-chave tem prioridade; "qualquer mensagem" vale quando nenhuma palavra-chave bateu.
    let flow = input.text
      ? flows.find((f) => f.triggerType === 'KEYWORD' && matchesKeyword(input.text!, f.keywords))
      : undefined;
    if (!flow) {
      const any = flows.find((f) => f.triggerType === 'ANY');
      if (any) {
        const since = new Date(this.now().getTime() - ANY_COOLDOWN_MS);
        const recent = await this.prisma.flowRun.findFirst({
          where: {
            flowId: any.id,
            conversationId: input.conversationId,
            startedAt: { gt: since },
          },
        });
        if (!recent) flow = any;
      }
    }
    if (!flow) return 'ignored';
    try {
      const created = await this.createRun(flow.id, input.conversationId, 'keyword');
      await this.advance(created.id);
      return 'consumed';
    } catch (err) {
      if (err instanceof FlowError && err.code === 'BUSY') return 'consumed';
      this.log('Fluxo não iniciado', { flowId: flow.id, err: String(err) });
      return 'ignored';
    }
  }

  // ─── Execução ─────────────────────────────────────────────────────────────

  /** Retoma execuções prontas: novas, com prazo vencido, resposta recebida ou pagamento resolvido. */
  async tick(limit = 50): Promise<number> {
    const now = this.now();
    const candidates = await this.prisma.flowRun.findMany({
      where: {
        status: { in: ACTIVE },
        OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
      },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
    let n = 0;
    for (const r of candidates) {
      if (!(await this.isReady(r))) continue;
      await this.advance(r.id).catch((err: unknown) =>
        this.log('Falha ao avançar fluxo', { runId: r.id, err: String(err) }),
      );
      n++;
    }
    return n;
  }

  private async isReady(r: FlowRun): Promise<boolean> {
    if (r.status === 'RUNNING') return true;
    if (r.waitKind === 'delay' || r.waitKind === 'reply')
      return !!r.waitUntil && r.waitUntil <= this.now();
    if (r.waitKind === 'payment') {
      const w = await this.prisma.paymentWait.findUnique({
        where: { resumeKey: `flow:${r.id}:${r.pc}` },
      });
      return !!w && w.status !== 'WAITING';
    }
    return false;
  }

  async advance(runId: string): Promise<void> {
    const now = this.now();
    const claim = await this.prisma.flowRun.updateMany({
      where: {
        id: runId,
        status: { in: ACTIVE },
        OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
      },
      data: { lockedUntil: new Date(now.getTime() + LOCK_MS) },
    });
    if (claim.count !== 1) return;
    try {
      await this.loop(runId);
    } finally {
      await this.prisma.flowRun
        .updateMany({ where: { id: runId }, data: { lockedUntil: null } })
        .catch(() => undefined);
    }
  }

  private async loop(runId: string) {
    let run = await this.prisma.flowRun.findUniqueOrThrow({ where: { id: runId } });
    if (!(await this.isReady(run))) return;
    const program = run.program as unknown as Instruction[];
    let ctx = { ...((run.context ?? {}) as Ctx) };
    let pc = run.pc;
    // Primeira execução: o índice 0 (Início) ainda não rodou; ao sair de uma espera, o bloco atual já rodou.
    let resumeHandle: string | null = null;

    if (run.status === 'WAITING') {
      const cur = program[pc];
      if (run.waitKind === 'payment') {
        const w = await this.prisma.paymentWait.findUniqueOrThrow({
          where: { resumeKey: `flow:${run.id}:${run.pc}` },
        });
        ctx.pagamento = w.outcome ?? 'TIMEOUT';
        resumeHandle = w.outcome === 'COMPLETED' ? 'paid' : 'unpaid';
      } else if (run.waitKind === 'reply') {
        resumeHandle = ctx._replied ? 'out' : 'timeout';
        delete ctx._replied;
      } else {
        resumeHandle = 'out';
        if (cur?.type === 'typing')
          await this.d.sender.presence?.(run.conversationId, 'paused').catch(() => undefined);
      }
      await this.prisma.flowRun.update({
        where: { id: run.id },
        data: {
          status: 'RUNNING',
          waitKind: null,
          waitUntil: null,
          context: ctx as Prisma.InputJsonValue,
        },
      });
    }

    for (let guard = 0; guard < MAX_STEPS_PER_ADVANCE; guard++) {
      const ins = program[pc];
      if (!ins) return this.finish(run, 'COMPLETED', ctx, pc);
      if (!('type' in ins))
        return this.finish(
          run,
          'FAILED',
          ctx,
          pc,
          'Execução do formato antigo: inicie o fluxo de novo.',
        );
      let handle: string | null;
      if (resumeHandle) {
        handle = resumeHandle;
        resumeHandle = null;
      } else {
        try {
          const r = await this.exec(run, ins, pc, ctx);
          ctx = r.ctx;
          await this.record(run.id, pc, ins.type, r.wait ? 'wait' : 'ok', {
            nodeId: ins.id,
            ...(r.details ?? {}),
          });
          if (r.wait) {
            // O pc fica no bloco que espera: o PaymentWait usa `flow:<run>:<pc>`.
            await this.prisma.flowRun.update({
              where: { id: run.id },
              data: {
                status: 'WAITING',
                pc,
                context: ctx as Prisma.InputJsonValue,
                waitKind: r.wait.kind,
                waitUntil: r.wait.until,
              },
            });
            return;
          }
          handle = r.handle;
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Erro inesperado.';
          await this.record(run.id, pc, ins.type, 'error', {
            nodeId: ins.id,
            message: message.slice(0, 300),
          });
          await this.finish(run, 'FAILED', ctx, pc, message.slice(0, 300));
          await notify(this.prisma, {
            severity: 'ERROR',
            category: 'PROCESSING',
            title: 'Fluxo interrompido por erro',
            message: `Bloco "${ins.type}": ${message.slice(0, 200)}`,
            accountId: run.accountId,
            dedupeKey: `flow-run-failed:${run.id}`,
          }).catch(() => undefined);
          return;
        }
      }
      const to = handle ? ins.next[handle] : undefined;
      if (to === undefined) return this.finish(run, 'COMPLETED', ctx, pc);
      pc = to;
      await this.prisma.flowRun.update({
        where: { id: run.id },
        data: { pc, context: ctx as Prisma.InputJsonValue },
      });
      run = await this.prisma.flowRun.findUniqueOrThrow({ where: { id: runId } });
      if (run.status !== 'RUNNING') return; // cancelado durante a execução
    }
    await this.finish(run, 'FAILED', ctx, pc, 'Fluxo com blocos demais em sequência.');
  }

  private async finish(
    run: FlowRun,
    status: 'COMPLETED' | 'FAILED',
    ctx: Ctx,
    pc: number,
    error?: string,
  ) {
    await this.prisma.flowRun.updateMany({
      where: { id: run.id, status: { in: ACTIVE } },
      data: {
        status,
        pc,
        context: ctx as Prisma.InputJsonValue,
        error: error ?? null,
        finishedAt: this.now(),
        waitKind: null,
        waitUntil: null,
      },
    });
  }

  private async record(runId: string, pc: number, type: string, outcome: string, details: object) {
    await this.prisma.flowRunStep
      .create({ data: { runId, pc, type, outcome, details: details as Prisma.InputJsonValue } })
      .catch(() => undefined);
  }

  // ─── Blocos ───────────────────────────────────────────────────────────────

  private async exec(
    run: FlowRun,
    ins: Instruction,
    pc: number,
    ctx: Ctx,
  ): Promise<{
    ctx: Ctx;
    handle: string | null;
    wait?: { kind: 'delay' | 'reply' | 'payment'; until: Date | null };
    details?: object;
  }> {
    const { sender } = this.d;
    const data = ins.data as Record<string, any>;
    const vars = ctx as Record<string, string | number | null>;
    const render = (t: unknown) => renderFlowText(String(t ?? ''), vars);
    const say = (text: string) => sender.sendText(run.conversationId, render(text));
    const after = (ms: number) => new Date(this.now().getTime() + ms);
    const media = async (kind: MediaKind) => {
      if (!sender.sendMedia)
        throw new FlowError('NO_MEDIA', 'O envio de arquivos não está disponível neste servidor.');
      await sender.sendMedia(run.conversationId, {
        assetId: String(data.assetId),
        kind,
        caption: render(data.caption),
      });
    };
    switch (ins.type) {
      case 'start':
        return { ctx, handle: 'out' };
      case 'text':
        await say(data.text);
        return { ctx, handle: 'out' };
      case 'image':
      case 'video':
      case 'audio':
      case 'document':
        await media(ins.type);
        return { ctx, handle: 'out' };
      case 'typing':
        await sender.presence?.(run.conversationId, 'composing');
        return {
          ctx,
          handle: 'out',
          wait: { kind: 'delay', until: after(Number(data.seconds) * 1000) },
          details: { seconds: data.seconds },
        };
      case 'ask':
        await say(data.text);
        return {
          ctx: { ...ctx, _ask: String(data.saveAs) },
          handle: null,
          wait: { kind: 'reply', until: after((Number(data.timeoutSeconds) || 86_400) * 1000) },
        };
      case 'delay':
        return {
          ctx,
          handle: 'out',
          wait: { kind: 'delay', until: after(Number(data.seconds) * 1000) },
          details: { seconds: data.seconds },
        };
      case 'randomizer': {
        const n = Math.max(2, Number(data.branches) || 2);
        const pick = Math.min(n, Math.floor((this.d.random ?? Math.random)() * n) + 1);
        return { ctx, handle: `b${pick}`, details: { caminho: pick } };
      }
      case 'goto':
        return { ctx, handle: 'out' };
      case 'payment': {
        const engine = this.needPayments();
        const email = render(data.customerEmail).trim() || this.d.defaultCustomerEmail || '';
        if (!email)
          throw new FlowError(
            'NO_EMAIL',
            'A AmploPay exige o e-mail do cliente. Pergunte o e-mail antes ou configure PAYMENTS_CUSTOMER_EMAIL.',
          );
        const conv = await this.prisma.conversation.findUniqueOrThrow({
          where: { id: run.conversationId },
        });
        const out = await runCreateChargeBlock(engine, {
          sourceType: 'flow',
          sourceId: run.flowId,
          flowId: run.flowId,
          flowExecutionId: run.id,
          conversationId: run.conversationId,
          idempotencyKey: `flow:${run.id}:${pc}`,
          amountCents: Number(data.amountCents),
          productName: data.productName ?? null,
          customer: {
            name: conv.title ?? conv.phoneE164 ?? 'Cliente',
            email,
            phone: conv.phoneE164,
          },
          selection: data.selection ?? { mode: 'AUTOMATIC' },
        });
        const next: Ctx = {
          ...ctx,
          transacao: out.internalId,
          valor: brl(Number(data.amountCents)),
          produto: data.productName ?? '',
          codigo_pix: out.pixCode ?? '',
          pagamento: 'PENDING',
        };
        const t = await engine.getTransaction(out.internalId);
        if (t.status === 'PENDING')
          await runSendPaymentBlock(engine, sender, {
            transactionId: out.internalId,
            conversationId: run.conversationId,
            includeQr: data.includeQr !== false,
            includeCode: data.includeCode !== false,
            instructions: data.instructions ? render(data.instructions) : null,
          });
        const w = await runWaitForPaymentBlock(engine, {
          transactionId: out.internalId,
          resumeKey: `flow:${run.id}:${pc}`,
          timeoutSeconds: Number(data.timeoutSeconds) || 3600,
        });
        if (w.resolved) {
          const outcome = w.outcome ?? 'TIMEOUT';
          return {
            ctx: { ...next, pagamento: outcome },
            handle: outcome === 'COMPLETED' ? 'paid' : 'unpaid',
            details: { transactionId: out.internalId, status: outcome },
          };
        }
        return {
          ctx: next,
          handle: null,
          wait: { kind: 'payment', until: null },
          details: { transactionId: out.internalId, status: out.status },
        };
      }
      case 'delivery': {
        const engine = this.needPayments();
        const r = await runReleaseContentBlock(engine, {
          transactionId: this.txOf(ctx),
          contentKey: String(data.contentKey),
          release: async () => {
            if (data.text) await say(data.text);
            if (data.assetId) {
              if (!sender.sendMedia)
                throw new FlowError('NO_MEDIA', 'O envio de arquivos não está disponível.');
              await sender.sendMedia(run.conversationId, {
                assetId: String(data.assetId),
                kind: 'document',
                caption: '',
              });
            }
          },
        });
        return { ctx, handle: 'out', details: { released: r.released } };
      }
      case 'note':
        return { ctx, handle: 'out' };
    }
  }

  private needPayments(): PaymentEngine {
    if (!this.d.payments)
      throw new FlowError(
        'NO_PAYMENTS',
        'O módulo de pagamentos não está configurado neste servidor.',
      );
    return this.d.payments;
  }

  private txOf(ctx: Ctx): string {
    if (!ctx.transacao)
      throw new FlowError('NO_CHARGE', 'Nenhuma cobrança foi criada antes deste bloco.');
    return String(ctx.transacao);
  }
}
