import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 3;

/** Endereço privado/local? (proteção contra o gateway ser usado para alcançar a rede interna) */
export function isPrivateAddress(ip: string): boolean {
  if (ip.includes(':')) {
    const l = ip.toLowerCase();
    return (
      l === '::1' ||
      l === '::' ||
      l.startsWith('fc') ||
      l.startsWith('fd') ||
      l.startsWith('fe80') ||
      l.startsWith('::ffff:127.') ||
      l.startsWith('::ffff:10.') ||
      l.startsWith('::ffff:192.168.')
    );
  }
  const [a, b] = ip.split('.').map(Number) as [number, number];
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

export type Resolver = (host: string) => Promise<string[]>;
const defaultResolver: Resolver = async (host) =>
  (await lookup(host, { all: true })).map((r) => r.address);

/**
 * Baixa a imagem do produto para anexar na publicação. Só https, só imagens, até 5 MB, no máximo 3
 * redirecionamentos (cada um conferido) e nunca para endereço privado.
 */
export async function fetchProductImage(
  url: string,
  deps: { fetchImpl?: typeof fetch; resolve?: Resolver } = {},
): Promise<{ data: Buffer; mimetype: string }> {
  const f = deps.fetchImpl ?? fetch;
  const resolve = deps.resolve ?? defaultResolver;
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const u = new URL(current);
    if (u.protocol !== 'https:') throw new Error('A imagem precisa estar em https.');
    const addrs = isIP(u.hostname) ? [u.hostname] : await resolve(u.hostname);
    if (!addrs.length || addrs.some(isPrivateAddress))
      throw new Error('Endereço da imagem não permitido.');
    const res = await f(current, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error('Redirecionamento sem destino.');
      current = new URL(loc, current).toString();
      continue;
    }
    if (!res.ok) throw new Error(`Imagem indisponível (HTTP ${res.status}).`);
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (!/^image\/(jpeg|png|webp)$/.test(type))
      throw new Error('O arquivo do produto não é uma imagem JPEG, PNG ou WebP.');
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > MAX_BYTES) throw new Error('Imagem grande demais (máximo 5 MB).');
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > MAX_BYTES)
      throw new Error('Imagem vazia ou grande demais (máximo 5 MB).');
    return { data: buf, mimetype: type };
  }
  throw new Error('Redirecionamentos demais ao baixar a imagem.');
}
