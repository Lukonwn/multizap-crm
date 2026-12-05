import { describe, expect, it } from 'vitest';
import {
  AmploPayAdapter,
  PaymentError,
  canTransition,
  normalizeAmploPayStatus,
  parseAmploPayWebhook,
  pixQrPng,
  providerCatalog,
  registerAdapter,
} from '../src';

const creds = { publicKey: 'pk_live_ABCDEF123456', secretKey: 'sk_live_SECRET987654' };
const PIX_CODE =
  '00020101021126530014BR.GOV.BCB.PIX0136254e-7f7b-4f4a-8e4b-2b5b3d3b3d3d52040000530398654041.005802BR5923Nome do Beneficiário6008Brasília62070503***6304A8E3';

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
function mock(handler: (c: Call) => { status?: number; json?: unknown }) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: URL, init: RequestInit) => {
    const c: Call = {
      url: String(url),
      method: String(init.method),
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(c);
    const r = handler(c);
    return new Response(r.json === undefined ? '' : JSON.stringify(r.json), {
      status: r.status ?? 200,
    });
  }) as unknown as typeof fetch;
  return { calls, adapter: new AmploPayAdapter({ fetchImpl }) };
}

const chargeInput = {
  identifier: 'mz-123',
  amountCents: 10050,
  method: 'PIX' as const,
  customer: { name: 'João da Silva', email: 'joao@example.com', phone: '(11) 99999-9999' },
  product: { id: 'p1', name: 'Curso' },
  callbackUrl: 'https://crm.example.com/api/webhooks/payments/acc-1',
};

describe('AmploPay: cobrança PIX', () => {
  it('envia exatamente o corpo documentado, com as chaves nos cabeçalhos', async () => {
    const { calls, adapter } = mock(() => ({
      json: {
        transactionId: 'tx-1',
        status: 'OK',
        fee: 5,
        webhookToken: 'tok-pedido',
        order: { id: 'o1' },
        pix: {
          code: PIX_CODE,
          image: 'https://img/qr',
          base64: '',
          expiresAt: '2026-12-06T12:00:00.000Z',
        },
      },
    }));
    const r = await adapter.createCharge(creds, chargeInput);
    const c = calls[0]!;
    expect(c.url).toBe('https://app.amplopay.com/api/v1/gateway/pix/receive');
    expect(c.method).toBe('POST');
    expect(c.headers['x-public-key']).toBe(creds.publicKey);
    expect(c.headers['x-secret-key']).toBe(creds.secretKey);
    expect(c.body).toEqual({
      identifier: 'mz-123',
      amount: 100.5,
      client: { name: 'João da Silva', email: 'joao@example.com', phone: '(11) 99999-9999' },
      products: [{ id: 'p1', name: 'Curso', quantity: 1, price: 100.5 }],
      metadata: { provider: 'multizap', orderId: 'mz-123' },
      callbackUrl: chargeInput.callbackUrl,
      isStrictWebhookToken: true,
    });
    expect(r).toMatchObject({
      externalTransactionId: 'tx-1',
      status: 'PENDING',
      feeCents: 500,
      webhookToken: 'tok-pedido',
      pix: { code: PIX_CODE, imageUrl: 'https://img/qr' },
    });
    expect(r.pix!.expiresAt!.toISOString()).toBe('2026-12-06T12:00:00.000Z');
  });

  it('criar com sucesso NÃO é pagar: mesmo que a API diga COMPLETED, fica pendente', async () => {
    const { adapter } = mock(() => ({
      json: {
        transactionId: 't',
        status: 'OK',
        transactionStatus: 'COMPLETED',
        pix: { code: PIX_CODE },
      },
    }));
    expect((await adapter.createCharge(creds, chargeInput)).status).toBe('PENDING');
  });

  it('recusa/falha do provedor vira FAILED com a descrição; sem código PIX é erro', async () => {
    const failed = mock(() => ({
      json: { transactionId: 't', status: 'REJECTED', errorDescription: 'Antifraude' },
    }));
    expect(await failed.adapter.createCharge(creds, chargeInput)).toMatchObject({
      status: 'FAILED',
      errorDescription: 'Antifraude',
      pix: null,
    });
    const noCode = mock(() => ({ json: { transactionId: 't', status: 'OK', pix: {} } }));
    await expect(noCode.adapter.createCharge(creds, chargeInput)).rejects.toMatchObject({
      code: 'PROVIDER',
    });
  });

  it('só PIX; telefone é opcional e só vai se informado', async () => {
    const { calls, adapter } = mock(() => ({
      json: { transactionId: 't', status: 'OK', pix: { code: PIX_CODE } },
    }));
    await expect(
      adapter.createCharge(creds, { ...chargeInput, method: 'CARD' as never }),
    ).rejects.toMatchObject({
      code: 'NOT_SUPPORTED',
    });
    await adapter.createCharge(creds, {
      ...chargeInput,
      customer: { name: 'A', email: 'a@a.com' },
    });
    expect((calls[0]!.body as { client: object }).client).toEqual({ name: 'A', email: 'a@a.com' });
  });

  it('erros: nunca vazam as chaves e são classificados', async () => {
    const e = (status: number, message = 'x', details?: unknown) =>
      mock(() => ({ status, json: { statusCode: status, errorCode: 'E', message, details } }))
        .adapter;
    await expect(e(401).createCharge(creds, chargeInput)).rejects.toMatchObject({ code: 'AUTH' });
    await expect(e(403).createCharge(creds, chargeInput)).rejects.toMatchObject({
      code: 'BLOCKED',
    });
    await expect(e(429).createCharge(creds, chargeInput)).rejects.toMatchObject({
      code: 'RATE_LIMIT',
    });
    await expect(e(500).createCharge(creds, chargeInput)).rejects.toMatchObject({
      code: 'PROVIDER',
    });
    const err = (await e(400, `chave ${creds.secretKey} inválida`, [
      { path: 'amount', error: { message: `Number must be >= 0.01 ${creds.publicKey}` } },
    ])
      .createCharge(creds, chargeInput)
      .catch((x: unknown) => x)) as PaymentError;
    expect(err.code).toBe('INVALID_DATA');
    expect(err.message).toContain('amount');
    expect(err.message).not.toContain(creds.secretKey);
    expect(err.message).not.toContain(creds.publicKey);
  });

  it('timeout e rede viram erros claros', async () => {
    const a = new AmploPayAdapter({
      fetchImpl: (async () => {
        throw Object.assign(new Error('x'), { name: 'TimeoutError' });
      }) as unknown as typeof fetch,
    });
    await expect(a.createCharge(creds, chargeInput)).rejects.toMatchObject({ code: 'TIMEOUT' });
    const b = new AmploPayAdapter({
      fetchImpl: (async () => {
        throw new Error('ECONNRESET');
      }) as unknown as typeof fetch,
    });
    await expect(b.createCharge(creds, chargeInput)).rejects.toMatchObject({ code: 'NETWORK' });
  });
});

describe('AmploPay: consulta, reembolso e credenciais', () => {
  it('consulta por id ou por identificador e normaliza os status', async () => {
    const { calls, adapter } = mock(() => ({
      json: {
        id: 'tx-1',
        clientIdentifier: 'mz-123',
        status: 'COMPLETED',
        amount: 100.5,
        payedAt: '2026-12-05T10:00:00.000Z',
      },
    }));
    const byId = await adapter.getTransaction(creds, { externalTransactionId: 'tx-1' });
    expect(calls[0]!.url).toBe('https://app.amplopay.com/api/v1/gateway/transactions?id=tx-1');
    expect(byId).toMatchObject({ status: 'COMPLETED', amountCents: 10050, identifier: 'mz-123' });
    await adapter.getTransaction(creds, { identifier: 'mz-123' });
    expect(calls[1]!.url).toBe(
      'https://app.amplopay.com/api/v1/gateway/transactions?clientIdentifier=mz-123',
    );
    for (const [p, i] of [
      ['PENDING', 'PENDING'],
      ['COMPLETED', 'COMPLETED'],
      ['FAILED', 'FAILED'],
      ['REFUNDED', 'REFUNDED'],
      ['CHARGED_BACK', 'CHARGED_BACK'],
      ['EXPIRED', 'EXPIRED'],
    ] as const)
      expect(normalizeAmploPayStatus(p)).toBe(i);
    expect(() => normalizeAmploPayStatus('OUTRO')).toThrow(PaymentError);
    await expect(adapter.getTransaction(creds, {})).rejects.toMatchObject({ code: 'INVALID_DATA' });
  });

  it('reembolso: corpo documentado e duplicidade reconhecida', async () => {
    const ok = mock(() => ({
      json: { id: 'r1', transactionId: 'tx-1', status: 'PENDING', amount: 49.8 },
    }));
    const r = await ok.adapter.refundTransaction(creds, {
      externalTransactionId: 'tx-1',
      reason: 'Cliente pediu',
      description: 'obs',
    });
    expect(ok.calls[0]!.url).toBe('https://app.amplopay.com/api/v1/gateway/producer/refunds');
    expect(ok.calls[0]!.body).toEqual({
      transactionId: 'tx-1',
      reason: 'Cliente pediu',
      description: 'obs',
    });
    expect(r).toEqual({ externalRefundId: 'r1', status: 'PENDING', amountCents: 4980 });
    const dup = mock(() => ({
      status: 422,
      json: {
        statusCode: 422,
        errorCode: 'GATEWAY_INVALID_ARGUMENT',
        message: 'Ja existe uma solicitacao de reembolso para esta transacao',
      },
    }));
    await expect(
      dup.adapter.refundTransaction(creds, { externalTransactionId: 'tx-1', reason: 'x' }),
    ).rejects.toMatchObject({
      code: 'DUPLICATE',
    });
  });

  it('credenciais: 2xx válidas, 401 inválidas, outros erros não afirmam nada', async () => {
    expect((await mock(() => ({ json: {} })).adapter.validateCredentials(creds)).ok).toBe(true);
    const bad = await mock(() => ({
      status: 401,
      json: { message: 'x' },
    })).adapter.validateCredentials(creds);
    expect(bad.ok).toBe(false);
    expect(bad.message).toMatch(/recusadas/);
    const down = await mock(() => ({ status: 500, json: {} })).adapter.validateCredentials(creds);
    expect(down.ok).toBe(false);
    expect(down.message).toMatch(/Não foi possível validar/);
  });
});

describe('AmploPay: avisos (webhook)', () => {
  const tx = {
    id: 'tx-1',
    identifier: 'mz-123',
    status: 'COMPLETED',
    payedAt: '2026-12-05T10:00:00.000Z',
    amount: 100.5,
  };
  const paid = {
    event: 'TRANSACTION_PAID',
    token: 'tok-pedido',
    client: {
      name: 'João',
      email: 'j@x.com',
      phone: '1',
      cpf: '123.456.789-10',
      address: { street: 'Rua' },
    },
    transaction: { ...tx, pixMetadata: { payerName: 'Fulano', payerDocument: '123' } },
    trackProps: { ip: '1.2.3.4' },
    checkoutUrl: 'https://x',
  };

  it('traduz os eventos de transação para status internos', () => {
    const p = parseAmploPayWebhook(paid);
    expect(p).toMatchObject({
      kind: 'transaction',
      newStatus: 'COMPLETED',
      externalTransactionId: 'tx-1',
      externalIdentifier: 'mz-123',
      dedupeKey: 'TRANSACTION_PAID:tx-1',
      token: 'tok-pedido',
    });
    expect(p.paidAt!.toISOString()).toBe('2026-12-05T10:00:00.000Z');
    const map: Record<string, string | null> = {
      TRANSACTION_CREATED: null,
      TRANSACTION_CANCELED: 'CANCELED',
      TRANSACTION_REFUNDED: 'REFUNDED',
      TRANSACTION_CHARGED_BACK: 'CHARGED_BACK',
    };
    for (const [event, status] of Object.entries(map))
      expect(parseAmploPayWebhook({ event, token: 't', transaction: tx }).newStatus).toBe(status);
  });

  it('o corpo guardado não tem token, cliente, pagador, endereço nem rastreamento', () => {
    const json = JSON.stringify(parseAmploPayWebhook(paid).redacted);
    for (const secret of [
      'tok-pedido',
      'João',
      'j@x.com',
      '123.456.789-10',
      'Rua',
      'Fulano',
      '1.2.3.4',
      'checkoutUrl',
    ])
      expect(json).not.toContain(secret);
    expect(json).toContain('tx-1');
  });

  it('eventos de reembolso e eventos que o sistema não usa', () => {
    const base = { token: 't', transaction: tx };
    expect(
      parseAmploPayWebhook({
        ...base,
        event: 'REFUND_COMPLETED',
        refund: { id: 'r1', status: 'COMPLETED', amountReceived: 49.8, amountRequested: 49.8 },
      }),
    ).toMatchObject({
      kind: 'refund',
      dedupeKey: 'REFUND_COMPLETED:r1',
      refund: { externalRefundId: 'r1', status: 'COMPLETED', amountCents: 4980 },
    });
    expect(
      parseAmploPayWebhook({
        ...base,
        event: 'REFUND_REJECTED',
        refund: { id: 'r1', status: 'CANCELED', rejectedReason: 'x' },
      }).refund,
    ).toMatchObject({ status: 'CANCELED', rejectedReason: 'x' });
    expect(parseAmploPayWebhook({ ...base, event: 'SESSION_CREATED' }).kind).toBe('other');
  });

  it('rejeita aviso malformado', () => {
    for (const bad of [
      null,
      {},
      { event: 'TRANSACTION_PAID' },
      { token: 't' },
      { event: 'TRANSACTION_PAID', token: 't' },
      { event: 'TRANSACTION_PAID', token: 't', transaction: {} },
    ])
      expect(() => parseAmploPayWebhook(bad)).toThrow(PaymentError);
  });
});

describe('QR Code, transições e catálogo', () => {
  it('gera um PNG real a partir do pix.code', async () => {
    const png = await pixQrPng(PIX_CODE);
    expect(png.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    expect(png.length).toBeGreaterThan(500);
  });
  it('nunca volta atrás de reembolso/chargeback nem de pago para pendente', () => {
    expect(canTransition('PENDING', 'COMPLETED')).toBe(true);
    expect(canTransition('EXPIRED', 'COMPLETED')).toBe(true); // o provedor é a verdade
    expect(canTransition('COMPLETED', 'PENDING')).toBe(false);
    expect(canTransition('COMPLETED', 'REFUNDED')).toBe(true);
    expect(canTransition('REFUNDED', 'COMPLETED')).toBe(false);
    expect(canTransition('CHARGED_BACK', 'COMPLETED')).toBe(false);
    expect(canTransition('PENDING', 'PENDING')).toBe(false);
  });
  it('provedores futuros aparecem só como "não disponíveis"', () => {
    registerAdapter(new AmploPayAdapter());
    const cat = providerCatalog();
    expect(cat.find((p) => p.code === 'amplopay')).toMatchObject({ available: true });
    expect(cat.find((p) => p.code === 'stripe')).toMatchObject({ available: false });
  });
});
