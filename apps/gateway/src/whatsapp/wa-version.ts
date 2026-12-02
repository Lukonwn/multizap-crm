import { fetchLatestBaileysVersion, fetchLatestWaWebVersion } from 'baileys';

export type WaVersion = [number, number, number];

type Log = (msg: string, extra?: Record<string, unknown>) => void;

export interface WaVersionDeps {
  /** Versão embutida no Baileys (usada se nada melhor for obtido). */
  bundled?: WaVersion;
  /** Força uma versão ("2,3000,1056491763"). Útil se o WhatsApp mudar e a busca automática falhar. */
  override?: string;
  ttlMs?: number;
  fetchWeb?: () => Promise<{ version: number[]; isLatest?: boolean }>;
  fetchBaileys?: () => Promise<{ version: number[]; isLatest?: boolean }>;
  now?: () => number;
  log?: Log;
}

const parse = (v: string | undefined): WaVersion | null => {
  const m = v?.match(/^\s*(\d+)\s*[,.]\s*(\d+)\s*[,.]\s*(\d+)\s*$/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};

const plausible = (v: number[] | undefined, floor?: WaVersion): v is WaVersion =>
  !!v && v.length === 3 && v[0] === 2 && v[1]! >= 3000 && (!floor || v[2]! >= floor[2]);

/**
 * Versão do WhatsApp Web que a conexão anuncia. A versão embutida no Baileys envelhece: o WhatsApp
 * passa a recusar vinculações novas e a derrubar sessões de clientes muito antigos. Por isso a versão
 * atual é buscada (cache de 6 h), com a embutida como reserva. Nunca bloqueia: falha de rede = reserva.
 */
export class WaVersionProvider {
  private cached: { version: WaVersion; at: number; source: string } | null = null;
  private inflight: Promise<WaVersion | undefined> | null = null;

  constructor(private readonly d: WaVersionDeps = {}) {}

  private get log(): Log {
    return this.d.log ?? (() => undefined);
  }

  async get(): Promise<WaVersion | undefined> {
    const forced = parse(this.d.override);
    if (forced) return forced;
    const now = (this.d.now ?? Date.now)();
    if (this.cached && now - this.cached.at < (this.d.ttlMs ?? 6 * 3_600_000))
      return this.cached.version;
    this.inflight ??= this.refresh(now).finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async refresh(now: number): Promise<WaVersion | undefined> {
    const floor = this.d.bundled;
    const timeout = <T>(p: Promise<T>) =>
      Promise.race([
        p,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error('tempo esgotado')), 8_000).unref(),
        ),
      ]);
    const sources: [string, () => Promise<{ version: number[]; isLatest?: boolean }>][] = [
      ['web.whatsapp.com', this.d.fetchWeb ?? (() => fetchLatestWaWebVersion())],
      ['baileys-master', this.d.fetchBaileys ?? (() => fetchLatestBaileysVersion())],
    ];
    for (const [source, fetcher] of sources) {
      try {
        const r = await timeout(fetcher());
        if (r.isLatest !== false && plausible(r.version, floor)) {
          const changed = this.cached?.version.join('.') !== r.version.join('.');
          this.cached = { version: r.version, at: now, source };
          if (changed)
            this.log('Versão do WhatsApp Web em uso', { version: r.version.join('.'), source });
          return r.version;
        }
      } catch (err) {
        this.log('Não foi possível obter a versão do WhatsApp Web', { source, err: String(err) });
      }
    }
    // Falhou: mantém a última boa (mesmo vencida) ou a embutida no Baileys.
    if (this.cached) {
      this.cached.at = now - (this.d.ttlMs ?? 6 * 3_600_000) + 10 * 60_000; // tenta de novo em 10 min
      return this.cached.version;
    }
    this.log('Usando a versão embutida do Baileys', { version: floor?.join('.') ?? 'padrão' });
    return undefined;
  }
}
