import { brlFormat, DEFAULT_RADAR_TEMPLATE, renderRadarTemplate } from '@multizap/shared';
import { RadarError } from './affiliate';

export interface CreativeInput {
  template?: string | null;
  title: string;
  priceCents: number | null;
  previousPriceCents: number | null;
  discountPct: number | null;
  link: string | null;
}

const trimTitle = (t: string) => {
  const s = t.replace(/\s+/g, ' ').trim();
  return s.length > 120 ? `${s.slice(0, 117)}…` : s;
};

/**
 * CreativeEngine: monta a mensagem a partir de dados validados. Se faltar preço, desconto ou link, não monta
 * (nunca preenche com valores inventados).
 */
export function buildMessage(i: CreativeInput): string {
  if (!i.priceCents || !i.previousPriceCents || i.discountPct === null)
    throw new RadarError('INCOMPLETE', 'Faltam preço atual, preço anterior ou desconto confiável.');
  if (!i.link) throw new RadarError('NO_LINK', 'Falta o link de afiliado.');
  const pct = Number.isInteger(i.discountPct) ? String(i.discountPct) : i.discountPct.toFixed(1);
  return renderRadarTemplate(i.template || DEFAULT_RADAR_TEMPLATE, {
    produto: trimTitle(i.title),
    preco_anterior: brlFormat(i.previousPriceCents),
    preco_atual: brlFormat(i.priceCents),
    desconto: pct.replace('.', ','),
    link: i.link,
  });
}
