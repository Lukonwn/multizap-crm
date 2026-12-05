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
  compile,
  flowDefinitionSchema,
  matchesKeyword,
  renderFlowText,
  validateDefinition,
  type FlowDefinition,
  type Instruction,
  type SimpleStep,
} from '@multizap/shared';

/** Quem entrega as mensagens do fluxo (no MultiZap: o mesmo envio da Central/gateway). */
export type FlowSender = PaymentSender;

export interface RunnerDeps {
  prisma: PrismaClient;
  payments: PaymentEngine | null;
  sender: FlowSender;
  /** E-mail usado quando o passo não informa um (a AmploPay exige). */
  defaultCustomerEmail?: string;
  now?: () => Date;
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
    const parsed = flowDefinitionSchema.safeParse(flow.definition);
    if (!parsed.success) throw new FlowError('INVALID', 'A definição do fluxo é inválida.');
    const def = parsed.data as FlowDefinition;
    const problems = validateDefinition(def);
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
          program: compile(def) as unknown as Prisma.InputJsonValue,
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
          where: { id: run.id, status: 'WAITING', waitKind: 'reply' },
          data: {
            status: 'RUNNING',
            waitKind: null,
            waitUntil: null,
            context: {
              ...ctx,
              [key]: input.text.trim().slice(0, 500),
              resposta: input.text.trim().slice(0, 500),
            },
          },
        });
        if (claimed.count === 1) await this.advance(run.id);
      }
      return 'consumed';
    }
    if (!input.text) return 'ignored';
    const flows = await this.prisma.flow.findMany({
      where: {
        status: 'ACTIVE',
        triggerType: 'KEYWORD',
        OR: [{ accountId: null }, { accountId: input.accountId }],
      },
      orderBy: { createdAt: 'asc' },
    });
    const flow = flows.find((f) => matchesKeyword(input.text!, f.keywords));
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

  /** Retoma execuções prontas: novas, com prazo vencido ou com pagamento resolvido. */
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
    if (r.waitKind === 'delay') return !!r.waitUntil && r.waitUntil <= this.now();
    if (r.waitKind === 'reply') return !!r.waitUntil && r.waitUntil <= this.now();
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

    // Saindo de uma espera: registra como ela terminou.
    if (run.status === 'WAITING') {
      if (run.waitKind === 'payment') {
        const w = await this.prisma.paymentWait.findUniqueOrThrow({
          where: { resumeKey: `flow:${run.id}:${run.pc}` },
        });
        ctx.pagamento = w.outcome ?? 'TIMEOUT';
        pc = run.pc + 1; // o passo de espera termina aqui
      }
      if (run.waitKind === 'reply') {
        // Prazo da pergunta esgotou sem resposta: encerra sem inventar resposta.
        return this.finish(run, 'COMPLETED', ctx, pc, 'Sem resposta no prazo.');
      }
      await this.prisma.flowRun.update({
        where: { id: run.id },
        data: { status: 'RUNNING', waitKind: null, waitUntil: null },
      });
    }

    for (let guard = 0; guard < MAX_STEPS_PER_ADVANCE; guard++) {
      const ins = program[pc];
      if (!ins) return this.finish(run, 'COMPLETED', ctx, pc);

      if (ins.op === 'jump') {
        pc = ins.to;
        continue;
      }
      if (ins.op === 'if') {
        const hit = ins.statuses.includes(String(ctx.pagamento ?? ''));
        await this.record(run.id, pc, 'payment_condition', 'ok', {
          pagamento: ctx.pagamento ?? null,
          caminho: hit ? 'sim' : 'não',
        });
        pc = hit ? pc + 1 : ins.elseTo;
        continue;
      }
      try {
        const r = await this.exec(run, ins.step, pc, ctx);
        ctx = r.ctx;
        await this.record(run.id, pc, ins.step.type, r.wait ? 'wait' : 'ok', r.details ?? {});
        if (r.end) return this.finish(run, 'COMPLETED', ctx, pc + 1);
        if (r.wait) {
          // pc fica no passo que espera: o PaymentWait usa `flow:<run>:<pc>`.
          await this.prisma.flowRun.update({
            where: { id: run.id },
            data: {
              status: 'WAITING',
              pc: r.wait.keepPc ? pc : pc + 1,
              context: ctx as Prisma.InputJsonValue,
              waitKind: r.wait.kind,
              waitUntil: r.wait.until,
            },
          });
          return;
        }
        pc += 1;
        await this.prisma.flowRun.update({
          where: { id: run.id },
          data: { pc, context: ctx as Prisma.InputJsonValue },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Erro inesperado.';
        await this.record(run.id, pc, ins.step.type, 'error', { message: message.slice(0, 300) });
        await this.finish(run, 'FAILED', ctx, pc, message.slice(0, 300));
        await notify(this.prisma, {
          severity: 'ERROR',
          category: 'PROCESSING',
          title: 'Fluxo interrompido por erro',
          message: `Passo "${ins.step.type}": ${message.slice(0, 200)}`,
          accountId: run.accountId,
          dedupeKey: `flow-run-failed:${run.id}`,
        }).catch(() => undefined);
        return;
      }
      run = await this.prisma.flowRun.findUniqueOrThrow({ where: { id: runId } });
      if (run.status !== 'RUNNING') return; // cancelado durante a execução
    }
    await this.finish(run, 'FAILED', ctx, pc, 'Fluxo com passos demais em sequência.');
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

  // ─── Passos ───────────────────────────────────────────────────────────────

  private vars(ctx: Ctx) {
    return ctx as Record<string, string | number | null>;
  }

  private async exec(
    run: FlowRun,
    step: SimpleStep,
    pc: number,
    ctx: Ctx,
  ): Promise<{
    ctx: Ctx;
    end?: boolean;
    wait?:
      | { kind: 'delay' | 'reply'; until: Date | null; keepPc?: boolean }
      | { kind: 'payment'; until: null; keepPc: true };
    details?: object;
  }> {
    const { sender } = this.d;
    const say = (text: string) =>
      sender.sendText(run.conversationId, renderFlowText(text, this.vars(ctx)));
    switch (step.type) {
      case 'send_text':
        await say(step.text);
        return { ctx };
      case 'ask':
        await say(step.text);
        return {
          ctx: { ...ctx, _ask: step.saveAs },
          wait: {
            kind: 'reply',
            until: new Date(this.now().getTime() + (step.timeoutSeconds ?? 86_400) * 1000),
          },
        };
      case 'delay':
        return {
          ctx,
          wait: { kind: 'delay', until: new Date(this.now().getTime() + step.seconds * 1000) },
          details: { seconds: step.seconds },
        };
      case 'create_charge': {
        const engine = this.needPayments();
        const email =
          renderFlowText(step.customerEmail ?? '', this.vars(ctx)).trim() ||
          this.d.defaultCustomerEmail ||
          '';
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
          amountCents: step.amountCents,
          productName: step.productName ?? null,
          customer: {
            name: conv.title ?? conv.phoneE164 ?? 'Cliente',
            email,
            phone: conv.phoneE164,
          },
          selection: step.selection,
        });
        return {
          ctx: {
            ...ctx,
            transacao: out.internalId,
            valor: brl(step.amountCents),
            produto: step.productName ?? '',
            codigo_pix: out.pixCode ?? '',
            pagamento: 'PENDING',
          },
          details: { transactionId: out.internalId, status: out.status },
        };
      }
      case 'send_payment': {
        const engine = this.needPayments();
        const tx = this.txOf(ctx);
        const t = await engine.getTransaction(tx);
        if (t.status !== 'PENDING') return { ctx, details: { skipped: `status ${t.status}` } };
        await runSendPaymentBlock(engine, sender, {
          transactionId: tx,
          conversationId: run.conversationId,
          includeQr: step.includeQr,
          includeCode: step.includeCode,
          instructions: step.instructions
            ? renderFlowText(step.instructions, this.vars(ctx))
            : null,
        });
        return { ctx };
      }
      case 'wait_payment': {
        const engine = this.needPayments();
        const w = await runWaitForPaymentBlock(engine, {
          transactionId: this.txOf(ctx),
          resumeKey: `flow:${run.id}:${pc}`,
          timeoutSeconds: step.timeoutSeconds,
        });
        if (w.resolved) return { ctx: { ...ctx, pagamento: w.outcome ?? 'TIMEOUT' } };
        return { ctx, wait: { kind: 'payment', until: null, keepPc: true } };
      }
      case 'release_content': {
        const engine = this.needPayments();
        const r = await runReleaseContentBlock(engine, {
          transactionId: this.txOf(ctx),
          contentKey: step.contentKey,
          release: () => say(step.text),
        });
        return { ctx, details: { released: r.released } };
      }
      case 'post_sale': {
        const flag = `_ps_${step.id}`;
        if (step.delaySeconds && !ctx[flag])
          return {
            ctx: { ...ctx, [flag]: 1 },
            wait: {
              kind: 'delay',
              until: new Date(this.now().getTime() + step.delaySeconds * 1000),
              keepPc: true,
            },
          };
        await say(step.text);
        return { ctx };
      }
      case 'end':
        return { ctx, end: true };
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
      throw new FlowError('NO_CHARGE', 'Nenhuma cobrança foi criada antes deste passo.');
    return String(ctx.transacao);
  }
}
