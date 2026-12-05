import { PaymentError, type Credentials } from '../types';

export const AMPLOPAY_BASE_URL = 'https://app.amplopay.com/api/v1/gateway';

export interface AmploPayClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface ApiErrorBody {
  statusCode?: number;
  errorCode?: string;
  message?: string;
  details?: unknown;
}

/** Remove qualquer ocorrência das chaves do texto de erro. */
const scrub = (text: string, creds: Credentials) =>
  text.replaceAll(creds.secretKey, '***').replaceAll(creds.publicKey, '***').slice(0, 300);

/**
 * Cliente HTTP da AmploPay. Autenticação por cabeçalhos x-public-key / x-secret-key; as chaves nunca
 * aparecem em mensagens de erro, logs nem em respostas.
 */
export class AmploPayClient {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(o: AmploPayClientOptions = {}) {
    this.base = (o.baseUrl ?? AMPLOPAY_BASE_URL).replace(/\/$/, '');
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.timeoutMs = o.timeoutMs ?? 20_000;
  }

  async request<T>(
    creds: Credentials,
    method: 'GET' | 'POST',
    path: string,
    opts: { query?: Record<string, string | undefined>; body?: unknown } = {},
  ): Promise<T> {
    const url = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v) url.searchParams.set(k, v);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          'x-public-key': creds.publicKey,
          'x-secret-key': creds.secretKey,
          accept: 'application/json',
          ...(opts.body !== undefined && { 'content-type': 'application/json' }),
        },
        ...(opts.body !== undefined && { body: JSON.stringify(opts.body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const name = (err as Error).name;
      if (name === 'TimeoutError' || name === 'AbortError')
        throw new PaymentError('TIMEOUT', 'A AmploPay demorou demais para responder.');
      throw new PaymentError('NETWORK', 'Não foi possível conectar à AmploPay.');
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (res.ok) return data as T;
    throw this.toError(res.status, data as ApiErrorBody | null, creds);
  }

  private toError(status: number, body: ApiErrorBody | null, creds: Credentials): PaymentError {
    const msg = body?.message ? scrub(String(body.message), creds) : '';
    const detail = Array.isArray(body?.details)
      ? (body!.details as { path?: unknown; message?: unknown; error?: { message?: unknown } }[])
          .slice(0, 3)
          .map((d) => {
            const where = Array.isArray(d.path) ? d.path.join('.') : String(d.path ?? '');
            const why = String(d.error?.message ?? d.message ?? '');
            return where ? `${where}: ${why}` : why;
          })
          .filter(Boolean)
          .join('; ')
      : '';
    const full = [msg, detail && scrub(detail, creds)].filter(Boolean).join(' — ');
    if (status === 401)
      return new PaymentError(
        'AUTH',
        'Chaves da AmploPay recusadas (inválidas ou sem permissão).',
        401,
      );
    if (status === 403)
      return new PaymentError(
        'BLOCKED',
        'A AmploPay bloqueou o acesso (possível restrição de localização do servidor).',
        403,
      );
    if (status === 404)
      return new PaymentError('NOT_FOUND', full || 'Registro não encontrado na AmploPay.', 404);
    if (status === 429)
      return new PaymentError(
        'RATE_LIMIT',
        'Limite de requisições da AmploPay atingido. Tente em instantes.',
        429,
      );
    if (status === 400 || status === 422) {
      const duplicate = /ja existe|já existe|already exists/i.test(msg);
      return new PaymentError(
        duplicate ? 'DUPLICATE' : 'INVALID_DATA',
        full || 'A AmploPay recusou os dados enviados.',
        status,
      );
    }
    return new PaymentError(
      'PROVIDER',
      `A AmploPay respondeu com erro (${status}).${full ? ` ${full}` : ''}`,
      status,
    );
  }
}
