import { describe, expect, it, vi } from 'vitest';
import { WaVersionProvider, type WaVersion } from '../src/whatsapp/wa-version';

const BUNDLED: WaVersion = [2, 3000, 1043857760];
const ok = (rev: number) => async () => ({ version: [2, 3000, rev], isLatest: true });
const fail = async () => {
  throw new Error('rede');
};

describe('versão do WhatsApp Web', () => {
  it('usa a versão atual do WhatsApp Web (mais nova que a embutida) e guarda em cache', async () => {
    const fetchWeb = vi.fn(ok(1056491763));
    const p = new WaVersionProvider({ bundled: BUNDLED, fetchWeb, fetchBaileys: fail });
    expect(await p.get()).toEqual([2, 3000, 1056491763]);
    expect(await p.get()).toEqual([2, 3000, 1056491763]);
    expect(fetchWeb).toHaveBeenCalledTimes(1);
  });

  it('se o WhatsApp Web falhar, usa a versão do Baileys; se tudo falhar, usa a embutida (undefined)', async () => {
    const a = new WaVersionProvider({
      bundled: BUNDLED,
      fetchWeb: fail,
      fetchBaileys: ok(1056491763),
    });
    expect(await a.get()).toEqual([2, 3000, 1056491763]);
    const b = new WaVersionProvider({ bundled: BUNDLED, fetchWeb: fail, fetchBaileys: fail });
    expect(await b.get()).toBeUndefined();
  });

  it('ignora versões absurdas, mais velhas que a embutida ou marcadas como "não é a última"', async () => {
    const p = new WaVersionProvider({
      bundled: BUNDLED,
      fetchWeb: async () => ({ version: [2, 3000, 5], isLatest: true }),
      fetchBaileys: async () => ({ version: [2, 3000, 1099999999], isLatest: false }),
    });
    expect(await p.get()).toBeUndefined();
    const q = new WaVersionProvider({
      bundled: BUNDLED,
      fetchWeb: async () => ({ version: [9, 1, 1], isLatest: true }),
      fetchBaileys: fail,
    });
    expect(await q.get()).toBeUndefined();
  });

  it('WA_VERSION força uma versão sem consultar a rede', async () => {
    const fetchWeb = vi.fn(ok(1));
    const p = new WaVersionProvider({ bundled: BUNDLED, override: '2,3000,1060000000', fetchWeb });
    expect(await p.get()).toEqual([2, 3000, 1060000000]);
    expect(fetchWeb).not.toHaveBeenCalled();
  });

  it('renova depois do prazo e, se a renovação falhar, mantém a última versão boa', async () => {
    let t = 0;
    let revision = 1056491763;
    let down = false;
    const p = new WaVersionProvider({
      bundled: BUNDLED,
      ttlMs: 1000,
      now: () => t,
      fetchWeb: async () => {
        if (down) throw new Error('rede');
        return { version: [2, 3000, revision], isLatest: true };
      },
      fetchBaileys: fail,
    });
    expect(await p.get()).toEqual([2, 3000, 1056491763]);
    revision = 1060000000;
    t = 2000;
    expect(await p.get()).toEqual([2, 3000, 1060000000]);
    down = true;
    t = 4000;
    expect(await p.get()).toEqual([2, 3000, 1060000000]);
  });
});
