/**
 * Importação em lote do Radar: uma linha por produto, campos separados por `|`, tabulação ou `;`
 * em qualquer ordem. Os campos são reconhecidos pelo conteúdo:
 *  - links: o de afiliado (meli.la, /sec/, matt_tool) e o do anúncio;
 *  - valores em reais: o primeiro é o preço atual, o segundo o preço anterior;
 *  - o texto restante é o nome do produto.
 * Nada é inventado: sem preço atual ou sem nome/link a linha é recusada.
 */
export interface RadarImportRow {
  line: number;
  title: string | null;
  url: string | null;
  affiliateUrl: string | null;
  imageUrl: string | null;
  priceCents: number | null;
  previousPriceCents: number | null;
  titleGuessed: boolean;
  problems: string[];
  warnings: string[];
  ok: boolean;
}

const URL_RE = /^https?:\/\/\S+$/i;
const MONEY_RE = /^(?:R\$\s*)?\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?$|^(?:R\$\s*)?\d+(?:[.,]\d{1,2})?$/i;

export function parseMoneyToCents(raw: string): number | null {
  let s = raw.trim().replace(/^R\$\s*/i, '');
  if (!MONEY_RE.test(raw.trim())) return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100);
}

export function isImageUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /\.(jpe?g|png|webp)$/i.test(u.pathname) || /(^|\.)mlstatic\.com$/.test(u.hostname);
  } catch {
    return false;
  }
}

export function isAffiliateLink(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.hostname === 'meli.la' ||
      (/(^|\.)mercadoli(v|b)re\.com(\.br)?$/.test(u.hostname) &&
        (u.pathname.startsWith('/sec/') || u.searchParams.has('matt_tool')))
    );
  } catch {
    return false;
  }
}

/** Nome deduzido do trecho descritivo do endereço do anúncio (…/MLB-123-nome-do-produto). */
export function titleFromUrl(url: string): string | null {
  try {
    const seg = new URL(url).pathname.split('/').filter(Boolean);
    for (const s of seg) {
      const m = /^MLB-?\d+-(.+?)(?:-_JM)?$/i.exec(s);
      if (m?.[1]) {
        const t = m[1].replace(/-+/g, ' ').trim();
        if (t.length >= 3) return t.charAt(0).toUpperCase() + t.slice(1);
      }
    }
  } catch {
    /* sem nome */
  }
  return null;
}

export function parseRadarImport(text: string, max = 100): RadarImportRow[] {
  const rows: RadarImportRow[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length && rows.length < max; i++) {
    const raw = lines[i]!.trim();
    if (!raw || raw.startsWith('#')) continue;
    const parts = /[\t|;]/.test(raw)
      ? raw
          .split(/\t|\||;/)
          .map((p) => p.trim())
          .filter(Boolean)
      : raw.split(/\s+/).filter((t) => !/^R\$$/i.test(t));
    const urls: string[] = [];
    const money: number[] = [];
    const words: string[] = [];
    const problems: string[] = [];
    const warnings: string[] = [];
    for (const p of parts) {
      if (URL_RE.test(p)) urls.push(p);
      else {
        const c = parseMoneyToCents(p);
        if (c !== null) money.push(c);
        else words.push(p);
      }
    }
    const image = urls.find(isImageUrl) ?? null;
    const links = urls.filter((u) => u !== image);
    const affiliate = links.find(isAffiliateLink) ?? null;
    const product = links.find((u) => u !== affiliate) ?? null;
    const url = product ?? affiliate;
    let title = words.join(' ').trim() || null;
    let titleGuessed = false;
    if (!title && product) {
      title = titleFromUrl(product);
      titleGuessed = !!title;
      if (titleGuessed) warnings.push('Nome deduzido do endereço do anúncio — confira.');
    }
    if (!url) problems.push('Falta o link do anúncio.');
    if (links.length > 2)
      problems.push('Há links demais na linha (use um do anúncio e um de afiliado).');
    if (!title) problems.push('Falta o nome do produto.');
    if (money.length === 0) problems.push('Falta o preço atual.');
    if (money.length > 2) problems.push('Há valores demais (use preço atual e preço anterior).');
    const priceCents = money[0] ?? null;
    const previousPriceCents = money[1] ?? null;
    if (priceCents && previousPriceCents && previousPriceCents <= priceCents)
      warnings.push('Preço anterior não é maior que o atual: sem desconto.');
    if (!image) warnings.push('Sem imagem: a oferta ficará bloqueada até ter a foto do produto.');
    if (!affiliate) warnings.push('Sem link de afiliado: a oferta ficará aguardando o link.');
    if (!previousPriceCents)
      warnings.push('Sem preço anterior: o desconto não pode ser calculado.');
    rows.push({
      line: i + 1,
      title,
      url,
      affiliateUrl: affiliate,
      imageUrl: image,
      priceCents,
      previousPriceCents,
      titleGuessed,
      problems,
      warnings,
      ok: problems.length === 0,
    });
  }
  return rows;
}
