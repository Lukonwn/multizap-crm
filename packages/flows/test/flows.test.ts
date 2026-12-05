import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrisma, type PrismaClient } from '@multizap/database';
import { CredentialCipher } from '@multizap/shared/crypto';
import { AmploPayAdapter, PaymentEngine, registerAdapter } from '@multizap/payments';
import {
  compile,
  flowDefinitionSchema,
  matchesKeyword,
  renderFlowText,
  validateDefinition,
  type FlowDefinition,
} from '@multizap/shared';
import { FlowRunner, FlowError } from '../src';

const prisma: PrismaClient = createPrisma(process.env.TEST_DATABASE_URL!);
afterAll(() => prisma.$disconnect());
const cipher = new CredentialCipher(new Map([[1, randomBytes(32)]]), 1);
const PIX =
  '00020101021126530014BR.GOV.BCB.PIX0136abc52040000530398654041.005802BR6008Brasilia63041234';

let created = 0;
const status: Record<string, string> = {};
const sim = (async (url: URL) => {
  const path = new URL(String(url)).pathname.replace('/api/v1/gateway', '');
  const json = (st: number, d: unknown) => new Response(JSON.stringify(d), { status: st });
  if (path === '/pix/receive') {
    const id = `ext-${++created}`;
    status[id] = 'PENDING';
    return json(200, {
      transactionId: id,
      status: 'OK',
      fee: 1,
      webhookToken: 'tok',
      pix: { code: PIX, image: null, expiresAt: '2030-01-01T00:00:00.000Z' },
    });
  }
  return json(404, {});
}) as unknown as typeof fetch;

let sent: string[];
const sender = {
  sendText: async (_c: string, t: string) => void sent.push(`txt:${t}`),
  sendImage: async (_c: string, png: Buffer, cap: string) =>
    void sent.push(`img:${png.length > 100}:${cap.replaceAll(' ', ' ').replaceAll('\n', '|')}`),
};
let payments: PaymentEngine;
let runner: FlowRunner;
let t: Date;
let convId: string;
let accountId: string;

beforeEach(async () => {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(
    `TRUNCATE ${tables.map((x) => `"${x.tablename}"`).join(', ')} CASCADE`,
  );
  created = 0;
  sent = [];
  t = new Date('2026-12-06T10:00:00Z');
  registerAdapter(new AmploPayAdapter({ fetchImpl: sim }));
  payments = new PaymentEngine({
    prisma,
    cipher,
    webhookBaseUrl: 'https://x.test/api/webhooks/payments',
    now: () => t,
  });
  runner = new FlowRunner({ prisma, payments, sender, now: () => t });
  await payments.manager.createAccount({
    providerCode: 'amplopay',
    name: 'P',
    publicKey: 'pk_PUBLIC_0001',
    secretKey: 'sk_SECRET_0001',
    enabledMethods: ['PIX'],
    isDefault: true,
  });
  const acc = await prisma.account.create({
    data: { name: 'Loja', connectionType: 'WHATSAPP_WEB', status: 'CONNECTED' },
  });
  accountId = acc.id;
  convId = (
    await prisma.conversation.create({
      data: {
        accountId,
        remoteJid: '5511977776666@s.whatsapp.net',
        phoneE164: '+5511977776666',
        title: 'Maria',
        lastMessageAt: t,
      },
    })
  ).id;
});

const SALE: FlowDefinition = {
  steps: [
    { id: 'a', type: 'send_text', text: 'Olá {{nome}}! Vou preparar seu pedido.' },
    { id: 'b', type: 'ask', text: 'Qual o seu e-mail?', saveAs: 'email' },
    {
      id: 'c',
      type: 'create_charge',
      amountCents: 4990,
      productName: 'Curso',
      customerEmail: '{{email}}',
      selection: { mode: 'AUTOMATIC' },
    },
    {
      id: 'd',
      type: 'send_payment',
      includeQr: true,
      includeCode: true,
      instructions: 'Pague em 1 hora.',
    },
    { id: 'e', type: 'wait_payment', timeoutSeconds: 3600 },
    {
      id: 'f',
      type: 'payment_condition',
      statuses: ['COMPLETED'],
      then: [
        {
          id: 'g',
          type: 'release_content',
          contentKey: 'curso',
          text: 'Acesse: https://curso.example/{{nome}}',
        },
        { id: 'h', type: 'post_sale', text: 'Obrigado pela compra, {{nome}}!' },
      ],
      else: [
        {
          id: 'i',
          type: 'send_text',
          text: 'Não recebi o pagamento. Me chame se quiser tentar de novo.',
        },
      ],
    },
  ],
};

async function makeFlow(def: FlowDefinition = SALE, over: Record<string, unknown> = {}) {
  return prisma.flow.create({
    data: {
      name: 'Venda',
      status: 'ACTIVE',
      triggerType: 'KEYWORD',
      keywords: ['quero o curso'],
      definition: def as never,
      ...over,
    },
  });
}
const paid = async () => {
  const tx = await prisma.paymentTransaction.findFirstOrThrow();
  status[tx.externalTransactionId!] = 'COMPLETED';
  await payments.applyStatus(tx.id, 'COMPLETED', { source: 'webhook' });
};

describe('definição', () => {
  it('compila condições em saltos e valida a ordem dos passos', () => {
    const prog = compile(SALE);
    expect(prog.map((i) => i.op)).toEqual([
      'step',
      'step',
      'step',
      'step',
      'step',
      'if',
      'step',
      'step',
      'jump',
      'step',
    ]);
    expect(prog[5]).toMatchObject({ op: 'if', elseTo: 9 });
    expect(prog[8]).toMatchObject({ op: 'jump', to: 10 });
    expect(validateDefinition(SALE)).toEqual([]);
    const bad = validateDefinition({
      steps: [
        { id: 'x', type: 'send_payment', includeQr: true, includeCode: true },
        { id: 'y', type: 'release_content', contentKey: 'k', text: 'oi' },
        { id: 'x', type: 'post_sale', text: 'oi' },
      ],
    });
    expect(bad.map((p) => p.message).join('|')).toMatch(/Criar cobrança/);
    expect(bad.map((p) => p.message).join('|')).toMatch(/Aguardar pagamento/);
    expect(bad.map((p) => p.message).join('|')).toMatch(/repetido/);
    expect(validateDefinition({ steps: [] })[0]!.message).toMatch(/não tem passos/);
  });

  it('esquema recusa passo desconhecido, valor baixo e variável inválida', () => {
    expect(flowDefinitionSchema.safeParse({ steps: [{ id: 'a', type: 'hack' }] }).success).toBe(
      false,
    );
    expect(
      flowDefinitionSchema.safeParse({
        steps: [{ id: 'a', type: 'create_charge', amountCents: 10 }],
      }).success,
    ).toBe(false);
    expect(
      flowDefinitionSchema.safeParse({
        steps: [{ id: 'a', type: 'ask', text: 'x', saveAs: 'Email!' }],
      }).success,
    ).toBe(false);
    expect(flowDefinitionSchema.safeParse(SALE).success).toBe(true);
  });

  it('palavra-chave por palavra inteira, sem acento nem maiúscula; variáveis nunca vazam "{{}}"', () => {
    expect(matchesKeyword('Quero o CURSO, por favor!', ['quero o curso'])).toBe(true);
    expect(matchesKeyword('Informação', ['informacao'])).toBe(true);
    expect(matchesKeyword('guiado', ['guia'])).toBe(false);
    expect(matchesKeyword('oi', [])).toBe(false);
    expect(renderFlowText('Oi {{Nome}}, {{nada}}.', { nome: 'Ana' })).toBe('Oi Ana, .');
  });
});

describe('execução', () => {
  it('venda completa: só entrega depois do pagamento confirmado, uma única vez', async () => {
    const flow = await makeFlow();
    expect(
      await runner.handleInbound({ conversationId: convId, accountId, text: 'Oi, quero o curso!' }),
    ).toBe('consumed');
    expect(sent).toEqual(['txt:Olá Maria! Vou preparar seu pedido.', 'txt:Qual o seu e-mail?']);
    let run = await prisma.flowRun.findFirstOrThrow();
    expect(run).toMatchObject({ status: 'WAITING', waitKind: 'reply', flowId: flow.id });

    // resposta esperada continua o fluxo; cria cobrança com o e-mail informado
    expect(
      await runner.handleInbound({ conversationId: convId, accountId, text: 'maria@loja.com' }),
    ).toBe('consumed');
    run = await prisma.flowRun.findFirstOrThrow();
    expect(run).toMatchObject({ status: 'WAITING', waitKind: 'payment' });
    expect(sent.slice(2)).toEqual([
      'img:true:*Curso*|Valor: R$ 49,90|Pague em 1 hora.',
      `txt:${PIX}`,
    ]);
    const tx = await prisma.paymentTransaction.findFirstOrThrow();
    expect(tx).toMatchObject({
      status: 'PENDING',
      sourceType: 'flow',
      flowExecutionId: run.id,
      amountCents: 4990,
    });
    expect((tx.customerData as { email: string }).email).toBe('maria@loja.com');

    // nada liberado antes do pagamento, mesmo rodando o tick várias vezes
    await runner.tick();
    await runner.tick();
    expect(sent.some((s) => s.includes('curso.example'))).toBe(false);
    // mensagem do contato durante a espera é absorvida (IA não responde)
    expect(await runner.handleInbound({ conversationId: convId, accountId, text: 'e aí?' })).toBe(
      'consumed',
    );

    await paid();
    expect(await runner.tick()).toBe(1);
    expect(sent.slice(4)).toEqual([
      'txt:Acesse: https://curso.example/Maria',
      'txt:Obrigado pela compra, Maria!',
    ]);
    run = await prisma.flowRun.findFirstOrThrow();
    expect(run.status).toBe('COMPLETED');
    await runner.tick();
    expect(sent.filter((s) => s.includes('curso.example'))).toHaveLength(1);
    const steps = await prisma.flowRunStep.findMany({
      where: { runId: run.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(steps.map((s) => s.type)).toContain('payment_condition');
  });

  it('pagamento não feito no prazo: segue o caminho "senão" e nada é liberado', async () => {
    await makeFlow();
    await runner.handleInbound({ conversationId: convId, accountId, text: 'quero o curso' });
    await runner.handleInbound({ conversationId: convId, accountId, text: 'maria@loja.com' });
    t = new Date(t.getTime() + 2 * 3600_000);
    expect(await payments.expireWaits()).toBe(1);
    await runner.tick();
    expect(sent.at(-1)).toBe('txt:Não recebi o pagamento. Me chame se quiser tentar de novo.');
    expect(sent.some((s) => s.includes('curso.example'))).toBe(false);
    expect((await prisma.flowRun.findFirstOrThrow()).status).toBe('COMPLETED');
    expect(await prisma.paymentRelease.count()).toBe(0);
  });

  it('pergunta sem resposta no prazo encerra o fluxo sem inventar resposta', async () => {
    await makeFlow({
      steps: [
        { id: 'a', type: 'ask', text: 'E-mail?', saveAs: 'email', timeoutSeconds: 60 },
        { id: 'b', type: 'send_text', text: 'Recebi: {{email}}' },
      ],
    });
    await runner.handleInbound({ conversationId: convId, accountId, text: 'quero o curso' });
    t = new Date(t.getTime() + 120_000);
    await runner.tick();
    expect(sent).toEqual(['txt:E-mail?']);
    expect(await prisma.flowRun.findFirstOrThrow()).toMatchObject({
      status: 'COMPLETED',
      error: 'Sem resposta no prazo.',
    });
  });

  it('espera (delay) só retoma depois do prazo', async () => {
    await makeFlow({
      steps: [
        { id: 'a', type: 'delay', seconds: 300 },
        { id: 'b', type: 'send_text', text: 'Voltei' },
      ],
    });
    await runner.handleInbound({ conversationId: convId, accountId, text: 'quero o curso' });
    await runner.tick();
    expect(sent).toEqual([]);
    t = new Date(t.getTime() + 301_000);
    await runner.tick();
    expect(sent).toEqual(['txt:Voltei']);
  });

  it('uma execução por conversa; início manual exige fluxo ativo; cancelar para tudo', async () => {
    const flow = await makeFlow();
    const draft = await makeFlow(SALE, { status: 'DRAFT', name: 'Rascunho' });
    await expect(runner.createRun(draft.id, convId, 'manual')).rejects.toMatchObject({
      code: 'NOT_ACTIVE',
    });
    const run = await runner.createRun(flow.id, convId, 'manual');
    await expect(runner.createRun(flow.id, convId, 'manual')).rejects.toMatchObject({
      code: 'BUSY',
    });
    await runner.advance(run.id);
    expect(await runner.cancel(run.id)).toBe(true);
    expect(await runner.cancel(run.id)).toBe(false);
    await runner.handleInbound({ conversationId: convId, accountId, text: 'maria@loja.com' });
    expect(sent).toEqual(['txt:Olá Maria! Vou preparar seu pedido.', 'txt:Qual o seu e-mail?']);
    // depois de cancelado, pode começar outro
    await expect(runner.createRun(flow.id, convId, 'manual')).resolves.toBeTruthy();
  });

  it('fluxo de outra instância não dispara; palavra-chave sem fluxo não consome a mensagem', async () => {
    const other = await prisma.account.create({
      data: { name: 'Outra', connectionType: 'WHATSAPP_WEB', status: 'CONNECTED' },
    });
    await makeFlow(SALE, { accountId: other.id });
    expect(
      await runner.handleInbound({ conversationId: convId, accountId, text: 'quero o curso' }),
    ).toBe('ignored');
    expect(await runner.handleInbound({ conversationId: convId, accountId, text: 'bom dia' })).toBe(
      'ignored',
    );
    expect(await prisma.flowRun.count()).toBe(0);
    await expect(
      runner.createRun((await makeFlow(SALE, { accountId: other.id })).id, convId, 'manual'),
    ).rejects.toBeInstanceOf(FlowError);
  });

  it('sem e-mail do cliente: falha com mensagem clara, não cobra e avisa o administrador', async () => {
    await makeFlow({
      steps: [
        { id: 'c', type: 'create_charge', amountCents: 1000, selection: { mode: 'AUTOMATIC' } },
      ],
    });
    await runner.handleInbound({ conversationId: convId, accountId, text: 'quero o curso' });
    const run = await prisma.flowRun.findFirstOrThrow();
    expect(run.status).toBe('FAILED');
    expect(run.error).toMatch(/e-mail/);
    expect(created).toBe(0);
    expect((await prisma.systemNotification.findFirstOrThrow()).title).toMatch(
      /Fluxo interrompido/,
    );
  });

  it('e-mail padrão do servidor serve quando o passo não informa', async () => {
    runner = new FlowRunner({
      prisma,
      payments,
      sender,
      now: () => t,
      defaultCustomerEmail: 'cobranca@loja.com',
    });
    await makeFlow({
      steps: [
        { id: 'c', type: 'create_charge', amountCents: 1000, selection: { mode: 'AUTOMATIC' } },
        { id: 'e', type: 'wait_payment', timeoutSeconds: 600 },
      ],
    });
    await runner.handleInbound({ conversationId: convId, accountId, text: 'quero o curso' });
    expect(created).toBe(1);
    expect(
      ((await prisma.paymentTransaction.findFirstOrThrow()).customerData as { email: string })
        .email,
    ).toBe('cobranca@loja.com');
  });

  it('dois processos avançando ao mesmo tempo não duplicam mensagem nem cobrança', async () => {
    const flow = await makeFlow();
    const run = await runner.createRun(flow.id, convId, 'manual');
    await Promise.all([runner.advance(run.id), runner.advance(run.id), runner.advance(run.id)]);
    expect(sent).toEqual(['txt:Olá Maria! Vou preparar seu pedido.', 'txt:Qual o seu e-mail?']);
    await Promise.all([
      runner.handleInbound({ conversationId: convId, accountId, text: 'maria@loja.com' }),
      runner.handleInbound({ conversationId: convId, accountId, text: 'maria@loja.com' }),
    ]);
    expect(created).toBe(1);
  });

  it('editar o fluxo não muda a execução em andamento', async () => {
    const flow = await makeFlow();
    await runner.handleInbound({ conversationId: convId, accountId, text: 'quero o curso' });
    await prisma.flow.update({
      where: { id: flow.id },
      data: { definition: { steps: [{ id: 'z', type: 'send_text', text: 'NOVO' }] }, version: 2 },
    });
    await runner.handleInbound({ conversationId: convId, accountId, text: 'maria@loja.com' });
    expect(sent.join('|')).not.toContain('NOVO');
    expect(created).toBe(1);
  });
});
