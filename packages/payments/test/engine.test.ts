import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrisma, type PrismaClient } from '@multizap/database';
import { CredentialCipher } from '@multizap/shared/crypto';
import {
  AmploPayAdapter,
  EngineError,
  PaymentEngine,
  paymentConditionBlock,
  processWebhook,
  registerAdapter,
  runCreateChargeBlock,
  runReleaseContentBlock,
  runSendPaymentBlock,
  runWaitForPaymentBlock,
  type PaymentAdapter,
  type PaymentSender,
} from '../src';

const prisma: PrismaClient = createPrisma(process.env.TEST_DATABASE_URL!);
afterAll(() => prisma.$disconnect());
const cipher = new CredentialCipher(new Map([[1, randomBytes(32)]]), 1);

const PIX =
  '00020101021126530014BR.GOV.BCB.PIX0136abc52040000530398654041.005802BR6008Brasilia63041234';

// ── AmploPay simulada (nenhuma cobrança real) ───────────────────────────────
interface Sim {
  created: { body: Record<string, unknown>; publicKey: string }[];
  statusById: Record<string, string>;
  tokenSeq: number;
  failCreate?: number;
  credsStatus: number;
  refundError?: { status: number; message: string };
  getDown?: boolean;
}
let sim: Sim;
const simFetch = (async (url: URL, init: RequestInit) => {
  const u = new URL(String(url));
  const path = u.pathname.replace('/api/v1/gateway', '');
  const headers = init.headers as Record<string, string>;
  const body = init.body ? JSON.parse(String(init.body)) : {};
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
  if (path === '/producer/credentials')
    return json(sim.credsStatus, sim.credsStatus === 200 ? {} : { message: 'x' });
  if (path === '/pix/receive') {
    if (sim.failCreate)
      return json(sim.failCreate, {
        statusCode: sim.failCreate,
        errorCode: 'X',
        message: 'indisponível',
      });
    sim.created.push({ body, publicKey: headers['x-public-key']! });
    const id = `ext-${sim.created.length}`;
    sim.statusById[id] = 'PENDING';
    return json(200, {
      transactionId: id,
      status: 'OK',
      fee: 1,
      webhookToken: `tok-${sim.tokenSeq++}`,
      pix: { code: PIX, image: 'https://img', expiresAt: '2030-01-01T00:00:00.000Z' },
    });
  }
  if (path === '/transactions') {
    if (sim.getDown) return json(500, {});
    const id =
      u.searchParams.get('id') ??
      sim.created.find((c) => c.body.identifier === u.searchParams.get('clientIdentifier'))?.body
        .identifier;
    const ext =
      u.searchParams.get('id') ??
      `ext-${sim.created.findIndex((c) => c.body.identifier === id) + 1}`;
    const st = sim.statusById[ext];
    if (!st) return json(404, { statusCode: 404, message: 'não encontrada' });
    return json(200, {
      id: ext,
      clientIdentifier: 'x',
      status: st,
      amount: 10,
      payedAt: st === 'COMPLETED' ? '2026-12-05T10:00:00.000Z' : null,
    });
  }
  if (path === '/producer/refunds') {
    if (sim.refundError)
      return json(sim.refundError.status, {
        statusCode: sim.refundError.status,
        message: sim.refundError.message,
      });
    return json(200, {
      id: 'ref-1',
      transactionId: body.transactionId,
      status: 'PENDING',
      amount: 10,
    });
  }
  return json(404, {});
}) as unknown as typeof fetch;

let engine: PaymentEngine;
const statusEvents: string[] = [];
const waitEvents: string[] = [];

beforeEach(async () => {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(
    `TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} CASCADE`,
  );
  sim = { created: [], statusById: {}, tokenSeq: 1, credsStatus: 200 };
  registerAdapter(new AmploPayAdapter({ fetchImpl: simFetch }));
  engine = new PaymentEngine({
    prisma,
    cipher,
    webhookBaseUrl: 'https://crm.example.com/api/webhooks/payments',
  });
  statusEvents.length = 0;
  waitEvents.length = 0;
  engine.onStatusChange(async (e) => void statusEvents.push(`${e.from}>${e.to}`));
  engine.onWaitResumed(async (e) => void waitEvents.push(`${e.wait.resumeKey}:${e.outcome}`));
});

const account = (over: Record<string, unknown> = {}) =>
  engine.manager.createAccount({
    providerCode: 'amplopay',
    name: 'AmploPay Principal',
    publicKey: 'pk_PUBLIC_0001',
    secretKey: 'sk_SECRET_0001',
    enabledMethods: ['PIX'],
    isDefault: true,
    ...over,
  } as never);

const customer = { name: 'João Silva', email: 'joao@example.com', phone: '11999999999' };
const charge = (over: Record<string, unknown> = {}) =>
  engine.createCharge({
    amountCents: 1000,
    customer,
    productName: 'Curso',
    selection: { mode: 'AUTOMATIC' },
    ...over,
  } as never);
const hook = (
  accId: string,
  event: string,
  ext: string,
  token: string,
  identifier?: string,
  extra: Record<string, unknown> = {},
) =>
  processWebhook(engine, accId, {
    event,
    token,
    client: { name: 'João', email: 'j@x.com', cpf: '123.456.789-10' },
    transaction: { id: ext, identifier, status: 'COMPLETED', payedAt: '2026-12-05T10:00:00.000Z' },
    ...extra,
  });
const tokenOf = async (txId: string) => {
  const tx = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: txId } });
  return cipher
    .decrypt(Buffer.from(tx.webhookTokenEnc!), `payment:tx:${txId}:webhook-token`)
    .toString();
};

describe('gateways e contas', () => {
  it('cadastra várias contas do mesmo gateway, cada uma com credenciais e id próprios', async () => {
    const a = await account();
    const b = await account({
      name: 'AmploPay Loja 2',
      publicKey: 'pk_PUBLIC_0002',
      secretKey: 'sk_SECRET_0002',
      isDefault: false,
    });
    expect(a.id).not.toBe(b.id);
    expect(a.gatewayId).toBe(b.gatewayId);
    expect(await prisma.paymentGatewayAccount.count()).toBe(2);
    expect(engine.manager.loadCredentials(a)).toEqual({
      publicKey: 'pk_PUBLIC_0001',
      secretKey: 'sk_SECRET_0001',
    });
    expect(engine.manager.loadCredentials(b).secretKey).toBe('sk_SECRET_0002');
    await expect(account({ name: 'AmploPay Loja 2' })).rejects.toMatchObject({
      code: 'NAME_TAKEN',
    });
    await expect(account({ providerCode: 'stripe' })).rejects.toMatchObject({
      code: 'PROVIDER_UNKNOWN',
    });
  });

  it('credenciais ficam cifradas no banco e nunca aparecem nas listagens', async () => {
    const a = await account({ accountWebhookToken: 'token-da-conta' });
    const raw = await prisma.$queryRaw<
      { credentials_enc: Buffer; account_webhook_token_enc: Buffer }[]
    >`
      SELECT credentials_enc, account_webhook_token_enc FROM payment_gateway_accounts WHERE id = ${a.id}::uuid`;
    expect(raw[0]!.credentials_enc.toString('utf8')).not.toContain('sk_SECRET_0001');
    expect(raw[0]!.credentials_enc.toString('latin1')).not.toContain('pk_PUBLIC_0001');
    expect(raw[0]!.account_webhook_token_enc.toString('utf8')).not.toContain('token-da-conta');
    expect(a.secretKeyHint).toBe('…0001');
    expect(JSON.stringify(await engine.manager.overview())).not.toContain('SECRET');
    // chave errada de cifra: ilegível, com erro claro
    const other = new PaymentEngine({
      prisma,
      cipher: new CredentialCipher(new Map([[1, randomBytes(32)]]), 1),
      webhookBaseUrl: 'https://x',
    });
    expect(() => other.manager.loadCredentials(a)).toThrow(EngineError);
  });

  it('valida credenciais no provedor, marca inválida e reativa quando voltam a valer', async () => {
    const a = await account();
    sim.credsStatus = 401;
    expect(await engine.manager.testAccount(a.id)).toMatchObject({ ok: false });
    expect((await engine.manager.get(a.id)).status).toBe('INVALID');
    await expect(charge()).rejects.toMatchObject({ code: 'ACCOUNT_INVALID' });
    sim.credsStatus = 200;
    expect(await engine.manager.testAccount(a.id)).toMatchObject({ ok: true });
    const fresh = await engine.manager.get(a.id);
    expect(fresh).toMatchObject({ status: 'ACTIVE', lastValidationOk: true });
  });

  it('só uma conta é padrão; excluir conta com histórico apenas desativa', async () => {
    const a = await account();
    const b = await account({
      name: 'B',
      publicKey: 'pk_PUBLIC_0002',
      secretKey: 'sk_SECRET_0002',
      isDefault: false,
    });
    await engine.manager.setDefault(b.id);
    expect(
      (await prisma.paymentGatewayAccount.findMany({ where: { isDefault: true } })).map(
        (x) => x.id,
      ),
    ).toEqual([b.id]);
    await charge({ selection: { mode: 'MANUAL', accountId: a.id } });
    expect(await engine.manager.deleteAccount(a.id)).toBe('disabled');
    expect(await engine.manager.deleteAccount(b.id)).toBe('deleted'); // sem histórico: apaga
  });

  it('provedores futuros aparecem só como opção, sem integração funcional', async () => {
    const ov = await engine.manager.overview();
    expect(ov.find((p) => p.code === 'amplopay')).toMatchObject({
      available: true,
      status: 'EMPTY',
    });
    expect(ov.find((p) => p.code === 'mercadopago')).toMatchObject({ available: false });
  });
});

describe('cobrança PIX e seleção de conta', () => {
  it('cria a cobrança real no provedor: pendente, com PIX, token cifrado e conta registrada', async () => {
    const a = await account();
    const tx = await charge();
    expect(tx.status).toBe('PENDING'); // criar não é pagar
    expect(tx.externalTransactionId).toBe('ext-1');
    expect(tx.account.id).toBe(a.id);
    expect(tx.selection).toMatchObject({
      mode: 'AUTOMATIC',
      reason: 'conta padrão',
      accountId: a.id,
    });
    expect(tx.paymentData).toMatchObject({ code: PIX });
    expect(tx.feeCents).toBe(100);
    expect(sim.created[0]!.publicKey).toBe('pk_PUBLIC_0001');
    expect(sim.created[0]!.body).toMatchObject({
      amount: 10,
      callbackUrl: `https://crm.example.com/api/webhooks/payments/${a.id}`,
      isStrictWebhookToken: true,
    });
    expect(tx.externalIdentifier).toBe(sim.created[0]!.body.identifier);
    expect(await tokenOf(tx.id)).toBe('tok-1');
    expect(JSON.stringify(tx.paymentData)).not.toContain('tok-1');
    expect(
      await prisma.paymentTransactionEvent.count({ where: { transactionId: tx.id } }),
    ).toBeGreaterThanOrEqual(2);
  });

  it('seleção manual usa exatamente a conta escolhida', async () => {
    await account();
    const b = await account({
      name: 'Loja 2',
      publicKey: 'pk_PUBLIC_0002',
      secretKey: 'sk_SECRET_0002',
      isDefault: false,
    });
    const tx = await charge({ selection: { mode: 'MANUAL', accountId: b.id } });
    expect(tx.account.id).toBe(b.id);
    expect(sim.created[0]!.publicKey).toBe('pk_PUBLIC_0002');
    expect(tx.selection).toMatchObject({ mode: 'MANUAL', reason: 'manual' });
  });

  it('conta manual desativada interrompe, sem trocar silenciosamente de conta', async () => {
    await account();
    const b = await account({
      name: 'Loja 2',
      publicKey: 'pk_PUBLIC_0002',
      secretKey: 'sk_SECRET_0002',
      isDefault: false,
    });
    await engine.manager.updateAccount(b.id, { status: 'DISABLED' });
    await expect(charge({ selection: { mode: 'MANUAL', accountId: b.id } })).rejects.toMatchObject({
      code: 'ACCOUNT_DISABLED',
    });
    expect(sim.created).toHaveLength(0);
    await expect(
      charge({ selection: { mode: 'MANUAL', accountId: crypto.randomUUID() } }),
    ).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
    await expect(charge({ selection: { mode: 'MANUAL' } })).rejects.toMatchObject({
      code: 'ACCOUNT_NOT_FOUND',
    });
  });

  it('automático: sem conta padrão, com padrão desativada ou sem o método → erro controlado, nunca outra conta', async () => {
    await expect(charge()).rejects.toMatchObject({ code: 'NO_DEFAULT_ACCOUNT' });
    const a = await account();
    await account({
      name: 'Reserva',
      publicKey: 'pk_PUBLIC_0002',
      secretKey: 'sk_SECRET_0002',
      isDefault: false,
    });
    await engine.manager.updateAccount(a.id, { status: 'DISABLED' });
    await expect(charge()).rejects.toMatchObject({ code: 'ACCOUNT_DISABLED' }); // não cai na "Reserva"
    expect(sim.created).toHaveLength(0);
    await prisma.paymentGateway.updateMany({ data: { enabled: false } });
    await engine.manager.updateAccount(a.id, { status: 'ACTIVE' });
    await expect(charge()).rejects.toMatchObject({ code: 'GATEWAY_DISABLED' });
  });

  it('a mesma chave de idempotência gera uma cobrança só (e uma chamada ao provedor)', async () => {
    await account();
    const [x, y] = await Promise.all([
      charge({ idempotencyKey: 'pedido-1' }),
      charge({ idempotencyKey: 'pedido-1' }),
    ]);
    expect(x.id).toBe(y.id);
    expect(sim.created).toHaveLength(1);
    expect((await charge({ idempotencyKey: 'pedido-1' })).id).toBe(x.id);
    expect((await charge({ idempotencyKey: 'pedido-2' })).id).not.toBe(x.id);
  });

  it('falha do provedor deixa a transação FALHA com mensagem clara; dados inválidos nem chamam', async () => {
    await account();
    sim.failCreate = 500;
    await expect(charge()).rejects.toMatchObject({ code: 'CHARGE_FAILED' });
    const tx = await prisma.paymentTransaction.findFirstOrThrow();
    expect(tx).toMatchObject({ status: 'FAILED' });
    expect(tx.error).toMatch(/AmploPay/);
    sim.failCreate = undefined;
    await expect(charge({ amountCents: 0 })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(charge({ customer: { name: 'A', email: 'ruim' } })).rejects.toMatchObject({
      code: 'VALIDATION',
    });
    expect(sim.created).toHaveLength(0);
  });
});

describe('webhook: confirmação do pagamento', () => {
  async function pending() {
    const a = await account();
    const tx = await charge();
    return {
      a,
      tx,
      token: await tokenOf(tx.id),
      ext: tx.externalTransactionId!,
      ident: tx.externalIdentifier,
    };
  }

  it('aviso válido confirma o pagamento (conferido na API) e registra o evento sem dados sensíveis', async () => {
    const { a, tx, token, ext, ident } = await pending();
    sim.statusById[ext] = 'COMPLETED';
    const r = await hook(a.id, 'TRANSACTION_PAID', ext, token, ident);
    expect(r.httpStatus).toBe(200);
    const after = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: tx.id } });
    expect(after.status).toBe('COMPLETED');
    expect(after.paidAt?.toISOString()).toBe('2026-12-05T10:00:00.000Z');
    expect(statusEvents).toEqual(['PENDING>COMPLETED']);
    const ev = await prisma.paymentWebhookEvent.findFirstOrThrow({
      where: { transactionId: tx.id },
    });
    expect(ev).toMatchObject({
      validation: 'VALID',
      processing: 'PROCESSED',
      eventType: 'TRANSACTION_PAID',
    });
    expect(JSON.stringify(ev.payload)).not.toMatch(/tok-|João|123\.456|j@x\.com/);
  });

  it('token inválido: rejeita e não executa nenhum efeito', async () => {
    const { a, tx, ext, ident } = await pending();
    sim.statusById[ext] = 'COMPLETED';
    const r = await hook(a.id, 'TRANSACTION_PAID', ext, 'token-errado', ident);
    expect(r.httpStatus).toBe(401);
    expect(
      (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: tx.id } })).status,
    ).toBe('PENDING');
    expect(statusEvents).toEqual([]);
    expect(
      await prisma.paymentWebhookEvent.findFirstOrThrow({ where: { transactionId: tx.id } }),
    ).toMatchObject({
      validation: 'INVALID_TOKEN',
      processing: 'IGNORED',
    });
  });

  it('o token de um pedido não confirma outro pedido', async () => {
    const { a, token } = await pending();
    const tx2 = await charge();
    sim.statusById[tx2.externalTransactionId!] = 'COMPLETED';
    const r = await hook(
      a.id,
      'TRANSACTION_PAID',
      tx2.externalTransactionId!,
      token,
      tx2.externalIdentifier,
    );
    expect(r.httpStatus).toBe(401);
    expect(
      (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: tx2.id } })).status,
    ).toBe('PENDING');
  });

  it('aviso duplicado não vira novo pagamento nem repete os efeitos', async () => {
    const { a, token, ext, ident } = await pending();
    sim.statusById[ext] = 'COMPLETED';
    expect((await hook(a.id, 'TRANSACTION_PAID', ext, token, ident)).httpStatus).toBe(200);
    const again = await hook(a.id, 'TRANSACTION_PAID', ext, token, ident);
    expect(again).toMatchObject({ httpStatus: 200, body: { message: 'Aviso já processado.' } });
    await Promise.all([
      hook(a.id, 'TRANSACTION_PAID', ext, token, ident),
      hook(a.id, 'TRANSACTION_PAID', ext, token, ident),
    ]);
    expect(statusEvents).toEqual(['PENDING>COMPLETED']);
    expect(
      await prisma.paymentWebhookEvent.count({ where: { eventType: 'TRANSACTION_PAID' } }),
    ).toBe(1);
  });

  it('a consulta à API manda: aviso de pago com a API dizendo pendente não paga', async () => {
    const { a, tx, token, ext, ident } = await pending();
    sim.statusById[ext] = 'PENDING';
    const r = await hook(a.id, 'TRANSACTION_PAID', ext, token, ident);
    expect(r.httpStatus).toBe(200);
    expect(
      (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: tx.id } })).status,
    ).toBe('PENDING');
    expect(statusEvents).toEqual([]);
  });

  it('API de consulta fora do ar: vale o aviso autenticado pelo token do pedido', async () => {
    const { a, tx, token, ext, ident } = await pending();
    sim.getDown = true;
    await hook(a.id, 'TRANSACTION_PAID', ext, token, ident);
    expect(
      (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: tx.id } })).status,
    ).toBe('COMPLETED');
  });

  it('cancelado, reembolsado e chargeback atualizam o status interno; "criado" não muda nada', async () => {
    const { a, tx, token, ext, ident } = await pending();
    expect((await hook(a.id, 'TRANSACTION_CREATED', ext, token, ident)).httpStatus).toBe(200);
    expect(
      (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: tx.id } })).status,
    ).toBe('PENDING');
    await hook(a.id, 'TRANSACTION_CANCELED', ext, token, ident);
    expect(
      (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: tx.id } })).status,
    ).toBe('CANCELED');
    const t2 = await charge();
    sim.statusById[t2.externalTransactionId!] = 'COMPLETED';
    const tok2 = await tokenOf(t2.id);
    await hook(a.id, 'TRANSACTION_PAID', t2.externalTransactionId!, tok2, t2.externalIdentifier);
    await hook(
      a.id,
      'TRANSACTION_CHARGED_BACK',
      t2.externalTransactionId!,
      tok2,
      t2.externalIdentifier,
    );
    expect(
      (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: t2.id } })).status,
    ).toBe('CHARGED_BACK');
    // depois de chargeback nunca volta a "pago"
    await hook(a.id, 'TRANSACTION_PAID', t2.externalTransactionId!, tok2, t2.externalIdentifier);
    expect(
      (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: t2.id } })).status,
    ).toBe('CHARGED_BACK');
  });

  it('formato inválido, conta inexistente e transação desconhecida', async () => {
    const { a } = await pending();
    expect((await processWebhook(engine, a.id, { nada: true })).httpStatus).toBe(400);
    expect((await processWebhook(engine, crypto.randomUUID(), {})).httpStatus).toBe(404);
    const unknown = await hook(a.id, 'TRANSACTION_PAID', 'nao-existe', 'x', 'mz-nada');
    expect(unknown.httpStatus).toBe(404);
    expect(
      (
        await hook(a.id, 'SESSION_CREATED', 'nao-existe', 'x', 'mz-nada', {
          transaction: undefined,
        })
      ).httpStatus,
    ).toBe(200);
  });

  it('isolamento entre contas: o aviso de uma conta não mexe em transação de outra', async () => {
    const { tx, token, ext, ident } = await pending();
    const b = await account({
      name: 'Outra',
      publicKey: 'pk_PUBLIC_0002',
      secretKey: 'sk_SECRET_0002',
      isDefault: false,
    });
    sim.statusById[ext] = 'COMPLETED';
    const r = await hook(b.id, 'TRANSACTION_PAID', ext, token, ident);
    expect(r.httpStatus).toBe(404);
    expect(
      (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: tx.id } })).status,
    ).toBe('PENDING');
  });

  it('aviso antes de a cobrança ter o token (criação em andamento): pede novo envio', async () => {
    const a = await account();
    const row = await prisma.paymentTransaction.create({
      data: {
        gatewayId: a.gatewayId,
        gatewayAccountId: a.id,
        externalIdentifier: 'mz-criando',
        amountCents: 100,
        method: 'PIX',
        status: 'CREATING',
      },
    });
    const r = await hook(a.id, 'TRANSACTION_PAID', 'ext-x', 'qualquer', row.externalIdentifier);
    expect(r.httpStatus).toBe(503);
  });

  it('token da conta (opcional) também autentica; token inválido da conta não', async () => {
    const a = await account({ accountWebhookToken: 'token-da-conta' });
    const tx = await charge();
    sim.statusById[tx.externalTransactionId!] = 'COMPLETED';
    expect(
      (
        await hook(
          a.id,
          'TRANSACTION_PAID',
          tx.externalTransactionId!,
          'token-da-conta',
          tx.externalIdentifier,
        )
      ).httpStatus,
    ).toBe(200);
  });
});

describe('recuperação, expiração e reembolso', () => {
  it('recupera pela API quando o aviso se perdeu: expirado e pago', async () => {
    await account();
    const t1 = await charge();
    sim.statusById[t1.externalTransactionId!] = 'EXPIRED';
    expect((await engine.reconcile(t1.id)).status).toBe('EXPIRED');
    const t2 = await charge();
    sim.statusById[t2.externalTransactionId!] = 'COMPLETED';
    expect((await engine.reconcile(t2.id)).status).toBe('COMPLETED');
    expect(statusEvents).toEqual(['PENDING>EXPIRED', 'PENDING>COMPLETED']);
  });

  it('reembolso: pede ao provedor, não duplica, e o aviso de conclusão marca REEMBOLSADO', async () => {
    const a = await account();
    const tx = await charge();
    await expect(engine.refund(tx.id, { reason: 'Cliente pediu' })).rejects.toMatchObject({
      code: 'NOT_REFUNDABLE',
    }); // ainda pendente
    const token = await tokenOf(tx.id);
    sim.statusById[tx.externalTransactionId!] = 'COMPLETED';
    await hook(a.id, 'TRANSACTION_PAID', tx.externalTransactionId!, token, tx.externalIdentifier);
    const refund = await engine.refund(tx.id, { reason: 'Cliente pediu', requestedBy: 'admin' });
    expect(refund).toMatchObject({
      status: 'PENDING',
      externalRefundId: 'ref-1',
      amountCents: 1000,
    });
    await expect(engine.refund(tx.id, { reason: 'de novo' })).rejects.toMatchObject({
      code: 'REFUND_EXISTS',
    });
    const done = await hook(
      a.id,
      'REFUND_COMPLETED',
      tx.externalTransactionId!,
      token,
      tx.externalIdentifier,
      {
        refund: { id: 'ref-1', status: 'COMPLETED', amountReceived: 10, amountRequested: 10 },
      },
    );
    expect(done.httpStatus).toBe(200);
    expect(
      await prisma.paymentRefund.findUniqueOrThrow({ where: { transactionId: tx.id } }),
    ).toMatchObject({ status: 'COMPLETED' });
    expect(
      (await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: tx.id } })).status,
    ).toBe('REFUNDED');
  });

  it('erro no provedor marca o pedido como falho e permite tentar de novo; "já existe" no provedor não é falha', async () => {
    const a = await account();
    const tx = await charge();
    sim.statusById[tx.externalTransactionId!] = 'COMPLETED';
    await hook(
      a.id,
      'TRANSACTION_PAID',
      tx.externalTransactionId!,
      await tokenOf(tx.id),
      tx.externalIdentifier,
    );
    sim.refundError = { status: 500, message: 'fora' };
    await expect(engine.refund(tx.id, { reason: 'x1x' })).rejects.toMatchObject({
      code: 'REFUND_FAILED',
    });
    expect(
      (await prisma.paymentRefund.findUniqueOrThrow({ where: { transactionId: tx.id } })).status,
    ).toBe('FAILED');
    sim.refundError = {
      status: 422,
      message: 'Ja existe uma solicitacao de reembolso para esta transacao',
    };
    await expect(engine.refund(tx.id, { reason: 'x2x' })).rejects.toMatchObject({
      code: 'REFUND_EXISTS',
    });
    expect(
      (await prisma.paymentRefund.findUniqueOrThrow({ where: { transactionId: tx.id } })).status,
    ).toBe('PENDING');
  });
});

describe('blocos de pagamento no fluxo', () => {
  const sent: string[] = [];
  const sender: PaymentSender = {
    sendImage: async (_c, png, caption) =>
      void sent.push(
        `img:${png.length > 100}:${caption.replaceAll('\n', '|').replaceAll('\u00a0', ' ')}`,
      ),
    sendText: async (_c, text) => void sent.push(`txt:${text.slice(0, 12)}`),
  };

  it('cria cobrança, envia QR e código, aguarda e retoma após a confirmação; libera o conteúdo uma só vez', async () => {
    sent.length = 0;
    const a = await account();
    const out = await runCreateChargeBlock(engine, {
      amountCents: 4990,
      customer,
      productName: 'Curso de marketing',
      selection: { mode: 'AUTOMATIC' },
      sourceType: 'flow',
      flowId: 'f1',
      flowExecutionId: 'e1',
    });
    expect(out).toMatchObject({
      transactionId: 'ext-1',
      status: 'PENDING',
      paymentMethod: 'PIX',
      pixCode: PIX,
      amount: 49.9,
    });
    expect(out.expiresAt).toBe('2030-01-01T00:00:00.000Z');
    const convId = crypto.randomUUID();
    await runSendPaymentBlock(engine, sender, {
      transactionId: out.internalId,
      conversationId: convId,
      instructions: 'Pague em até 1 hora.',
    });
    expect(sent).toEqual([
      'img:true:*Curso de marketing*|Valor: R$ 49,90|Pague em até 1 hora.',
      `txt:${PIX.slice(0, 12)}`,
    ]);

    // aguardar: persiste a espera e NÃO libera nada antes do pagamento
    const w = await runWaitForPaymentBlock(engine, {
      transactionId: out.internalId,
      resumeKey: 'e1:wait1',
      timeoutSeconds: 3600,
    });
    expect(w).toMatchObject({ resolved: false, outcome: null });
    let deliveries = 0;
    await expect(
      runReleaseContentBlock(engine, {
        transactionId: out.internalId,
        contentKey: 'curso',
        release: async () => void deliveries++,
      }),
    ).rejects.toMatchObject({ code: 'NOT_REFUNDABLE' });
    expect(deliveries).toBe(0);

    // o webhook confirma → a espera é retomada
    sim.statusById['ext-1'] = 'COMPLETED';
    await hook(a.id, 'TRANSACTION_PAID', 'ext-1', await tokenOf(out.internalId), out.identifier);
    expect(waitEvents).toEqual(['e1:wait1:COMPLETED']);
    expect(
      await prisma.paymentWait.findUniqueOrThrow({ where: { resumeKey: 'e1:wait1' } }),
    ).toMatchObject({ status: 'RESUMED', outcome: 'COMPLETED' });
    expect(paymentConditionBlock('COMPLETED', ['COMPLETED', 'REFUNDED'])).toBe(true);
    expect(paymentConditionBlock('PENDING', 'COMPLETED')).toBe(false);

    // liberar: uma única vez, mesmo com chamadas repetidas e simultâneas
    const results = await Promise.all(
      [1, 2, 3].map(() =>
        runReleaseContentBlock(engine, {
          transactionId: out.internalId,
          contentKey: 'curso',
          release: async () => void deliveries++,
        }),
      ),
    );
    expect(results.filter((r) => r.released)).toHaveLength(1);
    expect(deliveries).toBe(1);
    // outro conteúdo da mesma venda é independente
    expect(
      (
        await runReleaseContentBlock(engine, {
          transactionId: out.internalId,
          contentKey: 'bonus',
          release: async () => void deliveries++,
        })
      ).released,
    ).toBe(true);
    expect(deliveries).toBe(2);
  });

  it('entrega que falha pode ser tentada de novo (não fica marcada como entregue)', async () => {
    await account();
    const tx = await charge();
    sim.statusById[tx.externalTransactionId!] = 'COMPLETED';
    await engine.reconcile(tx.id);
    await expect(
      runReleaseContentBlock(engine, {
        transactionId: tx.id,
        contentKey: 'k',
        release: async () => {
          throw new Error('falhou');
        },
      }),
    ).rejects.toThrow('falhou');
    expect(
      (
        await runReleaseContentBlock(engine, {
          transactionId: tx.id,
          contentKey: 'k',
          release: async () => undefined,
        })
      ).released,
    ).toBe(true);
  });

  it('espera: mesma chave não duplica, já pago resolve na hora e o prazo esgota', async () => {
    await account();
    const tx = await charge();
    const w1 = await runWaitForPaymentBlock(engine, {
      transactionId: tx.id,
      resumeKey: 'k1',
      timeoutSeconds: 1,
    });
    const w2 = await runWaitForPaymentBlock(engine, {
      transactionId: tx.id,
      resumeKey: 'k1',
      timeoutSeconds: 1,
    });
    expect(w2.waitId).toBe(w1.waitId);
    expect(await prisma.paymentWait.count()).toBe(1);
    await prisma.paymentWait.update({
      where: { id: w1.waitId },
      data: { timeoutAt: new Date(Date.now() - 1000) },
    });
    expect(await engine.expireWaits()).toBe(1);
    expect(waitEvents).toEqual(['k1:TIMEOUT']);
    expect(await engine.expireWaits()).toBe(0);
    sim.statusById[tx.externalTransactionId!] = 'EXPIRED';
    await engine.reconcile(tx.id);
    expect(
      await runWaitForPaymentBlock(engine, { transactionId: tx.id, resumeKey: 'k2' }),
    ).toMatchObject({ resolved: true, outcome: 'EXPIRED' });
  });
});

describe('novo provedor sem mexer no motor', () => {
  it('um adaptador de exemplo (fictício) funciona com o mesmo motor', async () => {
    const example: PaymentAdapter = {
      code: 'exemplo',
      name: 'Exemplo (referência de arquitetura)',
      getCapabilities: () => ({
        methods: ['PIX'],
        operations: ['createCharge', 'getTransaction', 'validateCredentials'],
      }),
      validateCredentials: async () => ({ ok: true, message: 'ok' }),
      createCharge: async (_c, i) => ({
        externalTransactionId: `ex-${i.identifier}`,
        status: 'PENDING',
        providerStatus: 'pending',
        feeCents: null,
        webhookToken: 'tok-ex',
        pix: { code: 'CODE', imageUrl: null, expiresAt: null },
        details: null,
        errorDescription: null,
      }),
      getTransaction: async () => {
        throw new Error('não usado');
      },
      refundTransaction: async () => {
        throw new Error('sem reembolso');
      },
      parseWebhook: () => {
        throw new Error('não usado');
      },
    };
    registerAdapter(example);
    const acc = await engine.manager.createAccount({
      providerCode: 'exemplo',
      name: 'Conta exemplo',
      publicKey: 'pub-exemplo',
      secretKey: 'sec-exemplo',
      enabledMethods: ['PIX'],
      isDefault: true,
    });
    const tx = await charge();
    expect(tx.gateway.code).toBe('exemplo');
    expect(tx.account.id).toBe(acc.id);
    await engine.applyStatus(tx.id, 'COMPLETED', { source: 'manual' });
    await expect(engine.refund(tx.id, { reason: 'teste ok' })).rejects.toMatchObject({
      code: 'NOT_SUPPORTED',
    });
  });
});
