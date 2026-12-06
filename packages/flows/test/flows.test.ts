import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrisma, type PrismaClient } from '@multizap/database';
import { CredentialCipher } from '@multizap/shared/crypto';
import { AmploPayAdapter, PaymentEngine, registerAdapter } from '@multizap/payments';
import {
  compileGraph,
  flowGraphSchema,
  matchesKeyword,
  renderFlowText,
  validateGraph,
  type FlowGraph,
  type NodeType,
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
  sendMedia: async (_c: string, m: { assetId: string; kind: string; caption: string }) =>
    void sent.push(`${m.kind}:${m.assetId.slice(0, 4)}:${m.caption}`),
  presence: async (_c: string, st: string) => void sent.push(`presence:${st}`),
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
  t = new Date(); // relógio real: startedAt vem do banco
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

type N = [id: string, type: NodeType, data?: Record<string, unknown>];
/** Monta um grafo: nós e conexões "origem.saída > destino" (saída padrão: out). */
function graph(nodes: N[], links: string[]): FlowGraph {
  return {
    nodes: [
      { id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} },
      ...nodes.map(([id, type, data], i) => ({
        id,
        type,
        position: { x: 200 * (i + 1), y: 0 },
        data: data ?? {},
      })),
    ],
    edges: links.map((l, i) => {
      const [from, target] = l.split('>').map((x) => x.trim()) as [string, string];
      const [source, h] = from.split('.') as [string, string | undefined];
      return { id: `e${i}`, source, sourceHandle: h ?? 'out', target };
    }),
  };
}

const SALE = graph(
  [
    ['a', 'text', { text: 'Olá {{nome}}! Vou preparar seu pedido.' }],
    ['b', 'ask', { text: 'Qual o seu e-mail?', saveAs: 'email' }],
    [
      'c',
      'payment',
      {
        amountCents: 4990,
        productName: 'Curso',
        customerEmail: '{{email}}',
        selection: { mode: 'AUTOMATIC' },
        instructions: 'Pague em 1 hora.',
        includeQr: true,
        includeCode: true,
        timeoutSeconds: 3600,
      },
    ],
    ['g', 'delivery', { contentKey: 'curso', text: 'Acesse: https://curso.example/{{nome}}' }],
    ['h', 'text', { text: 'Obrigado pela compra, {{nome}}!' }],
    ['i', 'text', { text: 'Não recebi o pagamento. Me chame se quiser tentar de novo.' }],
  ],
  ['start > a', 'a > b', 'b.out > c', 'c.paid > g', 'g > h', 'c.unpaid > i'],
);

async function makeFlow(def: FlowGraph = SALE, over: Record<string, unknown> = {}) {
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
  it('compila o grafo em instruções e valida o fluxo de venda', () => {
    expect(validateGraph(SALE)).toEqual([]);
    const prog = compileGraph(SALE);
    expect(prog[0]).toMatchObject({ id: 'start', type: 'start', next: { out: 1 } });
    const pay = prog.find((i) => i.type === 'payment')!;
    expect(Object.keys(pay.next).sort()).toEqual(['paid', 'unpaid']);
  });

  it('Entrega só vale depois da saída "Pago"; blocos soltos e destino inválido são recusados', () => {
    const msgs = (g: FlowGraph) =>
      validateGraph(g)
        .map((p) => p.message)
        .join('|');
    const pay = ['c', 'payment', SALE.nodes.find((n) => n.id === 'c')!.data] as N;
    const del = ['g', 'delivery', { contentKey: 'k', text: 'oi' }] as N;
    // entrega ligada à saída "Não pago"
    expect(msgs(graph([pay, del], ['start > c', 'c.unpaid > g']))).toMatch(/Pago/);
    // entrega ligada às duas saídas (via junção): a rota "não pago" também chega nela
    expect(
      msgs(
        graph(
          [pay, ['m', 'text', { text: 'x' }], del],
          ['start > c', 'c.paid > m', 'c.unpaid > m', 'm > g'],
        ),
      ),
    ).toMatch(/Pago/);
    // entrega só no caminho pago: ok
    expect(msgs(graph([pay, del], ['start > c', 'c.paid > g']))).toBe('');
    // solto, sem início conectado, go to inválido
    expect(msgs(graph([['a', 'text', { text: 'oi' }]], []))).toMatch(/Conecte o Início/);
    expect(
      msgs(
        graph(
          [
            ['a', 'text', { text: 'oi' }],
            ['z', 'text', { text: 'x' }],
          ],
          ['start > a'],
        ),
      ),
    ).toMatch(/desconectado/);
    expect(msgs(graph([['a', 'goto', { targetId: 'nada' }]], ['start > a']))).toMatch(/Go To/);
    expect(msgs(graph([], []))).toMatch(/não tem blocos/);
  });

  it('esquema recusa bloco desconhecido; dados inválidos aparecem na validação', () => {
    expect(
      flowGraphSchema.safeParse({
        nodes: [{ id: 'a', type: 'hack', position: { x: 0, y: 0 }, data: {} }],
        edges: [],
      }).success,
    ).toBe(false);
    expect(flowGraphSchema.safeParse(SALE).success).toBe(true);
    const low = graph([['c', 'payment', { amountCents: 10 }]], ['start > c']);
    expect(validateGraph(low).some((p) => p.nodeId === 'c' && /R\$ 1,00/.test(p.message))).toBe(
      true,
    );
    const bad = graph([['a', 'ask', { text: 'x', saveAs: 'Email!' }]], ['start > a']);
    expect(validateGraph(bad).some((p) => p.nodeId === 'a')).toBe(true);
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

    expect(
      await runner.handleInbound({ conversationId: convId, accountId, text: 'maria@loja.com' }),
    ).toBe('consumed');
    await runner.tick();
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

    await runner.tick();
    await runner.tick();
    expect(sent.some((s) => s.includes('curso.example'))).toBe(false);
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
    const steps = await prisma.flowRunStep.findMany({ where: { runId: run.id } });
    expect(steps.map((s) => s.type)).toContain('delivery');
  });

  it('pagamento não feito no prazo: segue a saída "Não pago" e nada é liberado', async () => {
    await makeFlow();
    await runner.handleInbound({ conversationId: convId, accountId, text: 'quero o curso' });
    await runner.handleInbound({ conversationId: convId, accountId, text: 'maria@loja.com' });
    await runner.tick();
    t = new Date(t.getTime() + 2 * 3600_000);
    expect(await payments.expireWaits()).toBe(1);
    await runner.tick();
    expect(sent.at(-1)).toBe('txt:Não recebi o pagamento. Me chame se quiser tentar de novo.');
    expect(sent.some((s) => s.includes('curso.example'))).toBe(false);
    expect((await prisma.flowRun.findFirstOrThrow()).status).toBe('COMPLETED');
    expect(await prisma.paymentRelease.count()).toBe(0);
  });

  it('pergunta: sem resposta no prazo segue a saída "Sem resposta" (ou encerra se não houver)', async () => {
    await makeFlow(
      graph(
        [
          ['a', 'ask', { text: 'E-mail?', saveAs: 'email', timeoutSeconds: 60 }],
          ['b', 'text', { text: 'Recebi: {{email}}' }],
          ['c', 'text', { text: 'Sem problemas, falamos depois.' }],
        ],
        ['start > a', 'a.out > b', 'a.timeout > c'],
      ),
    );
    await runner.handleInbound({ conversationId: convId, accountId, text: 'quero o curso' });
    t = new Date(t.getTime() + 120_000);
    await runner.tick();
    expect(sent).toEqual(['txt:E-mail?', 'txt:Sem problemas, falamos depois.']);
    expect((await prisma.flowRun.findFirstOrThrow()).status).toBe('COMPLETED');
  });

  it('delay e "digitando" só retomam depois do prazo', async () => {
    await makeFlow(
      graph(
        [
          ['d', 'delay', { seconds: 300 }],
          ['y', 'typing', { seconds: 4 }],
          ['b', 'text', { text: 'Voltei' }],
        ],
        ['start > d', 'd > y', 'y > b'],
      ),
    );
    await runner.handleInbound({ conversationId: convId, accountId, text: 'quero o curso' });
    await runner.tick();
    expect(sent).toEqual([]);
    t = new Date(t.getTime() + 301_000);
    await runner.tick();
    expect(sent).toEqual(['presence:composing']);
    t = new Date(t.getTime() + 5_000);
    await runner.tick();
    expect(sent).toEqual(['presence:composing', 'presence:paused', 'txt:Voltei']);
  });

  it('mídia da biblioteca, randomizer e go to', async () => {
    const asset = '11111111-1111-4111-8111-111111111111';
    runner = new FlowRunner({ prisma, payments, sender, now: () => t, random: () => 0.99 });
    await makeFlow(
      graph(
        [
          ['i', 'image', { assetId: asset, caption: 'Oi {{nome}}' }],
          ['r', 'randomizer', { branches: 3 }],
          ['x1', 'text', { text: 'um' }],
          ['x2', 'text', { text: 'dois' }],
          ['x3', 'text', { text: 'tres' }],
          ['n', 'ask', { text: 'de novo?', saveAs: 'resp' }],
          ['go', 'goto', { targetId: 'x1' }],
        ],
        [
          'start > i',
          'i > r',
          'r.b1 > x1',
          'r.b2 > x2',
          'r.b3 > x3',
          'x3 > n',
          'n.out > go',
          'x1 > n',
        ],
      ),
    );
    await runner.handleInbound({ conversationId: convId, accountId, text: 'quero o curso' });
    expect(sent).toEqual(['image:1111:Oi Maria', 'txt:tres', 'txt:de novo?']);
    await runner.handleInbound({ conversationId: convId, accountId, text: 'sim' });
    await runner.tick();
    expect(sent.slice(3)).toEqual(['txt:um', 'txt:de novo?']);
  });

  it('gatilho "qualquer mensagem": inicia com texto ou mídia, palavra-chave vence, 24 h por contato', async () => {
    const anyFlow = await makeFlow(graph([['a', 'text', { text: 'Bem-vinda!' }]], ['start > a']), {
      triggerType: 'ANY',
      keywords: [],
      name: 'Boas-vindas',
    });
    expect(await runner.handleInbound({ conversationId: convId, accountId, text: null })).toBe(
      'consumed',
    );
    expect(sent).toEqual(['txt:Bem-vinda!']);
    // mesmo contato logo depois: não reinicia
    expect(await runner.handleInbound({ conversationId: convId, accountId, text: 'oi' })).toBe(
      'ignored',
    );
    t = new Date(t.getTime() + 25 * 3600_000);
    expect(await runner.handleInbound({ conversationId: convId, accountId, text: 'oi' })).toBe(
      'consumed',
    );
    expect(await prisma.flowRun.count({ where: { flowId: anyFlow.id } })).toBe(2);
    // com palavra-chave que combina, o fluxo da palavra-chave vence
    await prisma.flowRun.updateMany({ data: { status: 'COMPLETED' } });
    const kw = await makeFlow(SALE);
    await runner.handleInbound({ conversationId: convId, accountId, text: 'quero o curso' });
    expect(await prisma.flowRun.count({ where: { flowId: kw.id } })).toBe(1);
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

  const PAY_ONLY = graph(
    [
      [
        'c',
        'payment',
        { amountCents: 1000, selection: { mode: 'AUTOMATIC' }, timeoutSeconds: 600 },
      ],
    ],
    ['start > c'],
  );

  it('sem e-mail do cliente: falha com mensagem clara, não cobra e avisa o administrador', async () => {
    await makeFlow(PAY_ONLY);
    await runner.handleInbound({ conversationId: convId, accountId, text: 'quero o curso' });
    const run = await prisma.flowRun.findFirstOrThrow();
    expect(run.status).toBe('FAILED');
    expect(run.error).toMatch(/e-mail/);
    expect(created).toBe(0);
    expect((await prisma.systemNotification.findFirstOrThrow()).title).toMatch(
      /Fluxo interrompido/,
    );
  });

  it('e-mail padrão do servidor serve quando o bloco não informa', async () => {
    runner = new FlowRunner({
      prisma,
      payments,
      sender,
      now: () => t,
      defaultCustomerEmail: 'cobranca@loja.com',
    });
    await makeFlow(PAY_ONLY);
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
    await runner.tick();
    expect(created).toBe(1);
  });

  it('editar o fluxo não muda a execução em andamento', async () => {
    const flow = await makeFlow();
    await runner.handleInbound({ conversationId: convId, accountId, text: 'quero o curso' });
    await prisma.flow.update({
      where: { id: flow.id },
      data: {
        definition: graph([['z', 'text', { text: 'NOVO' }]], ['start > z']) as never,
        version: 2,
      },
    });
    await runner.handleInbound({ conversationId: convId, accountId, text: 'maria@loja.com' });
    expect(sent.join('|')).not.toContain('NOVO');
    expect(created).toBe(1);
  });
});
