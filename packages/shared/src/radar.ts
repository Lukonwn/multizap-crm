import { z } from 'zod';

// ─── Funções puras (usadas pela API, pelo worker e pela tela de pré-visualização) ───

export const brlFormat = (cents: number) =>
  (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/ /g, ' ');

/**
 * ((anterior − atual) / anterior) × 100, arredondado a 2 casas.
 * Só calcula quando há preço anterior confiável (maior que o atual); senão devolve null — nunca inventa.
 */
export function calcDiscountPct(
  previousCents: number | null | undefined,
  currentCents: number | null | undefined,
): number | null {
  if (!previousCents || !currentCents) return null;
  if (!(previousCents > 0) || !(currentCents > 0) || currentCents >= previousCents) return null;
  return Math.round(((previousCents - currentCents) / previousCents) * 10_000) / 100;
}

export const RADAR_TEMPLATE_VARS = [
  'produto',
  'preco_anterior',
  'preco_atual',
  'desconto',
  'link',
] as const;

export const DEFAULT_RADAR_TEMPLATE =
  '✨ {{produto}}\n\n💰 De: {{preco_anterior}}\n🔥 Por: {{preco_atual}}\n😱 {{desconto}}% OFF\n\n🏷️ OFERTA DISPONÍVEL!\n\n👇 ACESSE AQUI:\n{{link}}\n\n⚠️ Preço e disponibilidade podem mudar sem aviso.';

/** Substitui {{variável}}; variável desconhecida vira vazio (nunca aparece "{{...}}" para o público). */
export function renderRadarTemplate(template: string, vars: Record<string, string>): string {
  return template
    .replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_m, k: string) => vars[k.toLowerCase()] ?? '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Variáveis que o modelo PRECISA ter para a mensagem fazer sentido. */
export function templateProblems(template: string): string[] {
  const out: string[] = [];
  if (!/\{\{\s*link\s*\}\}/i.test(template)) out.push('O modelo precisa conter {{link}}.');
  if (!/\{\{\s*produto\s*\}\}/i.test(template)) out.push('O modelo precisa conter {{produto}}.');
  if (!/\{\{\s*preco_atual\s*\}\}/i.test(template))
    out.push('O modelo precisa conter {{preco_atual}}.');
  return out;
}

/** Link de afiliado: só https, sem credenciais embutidas, e diferente do link comum do produto. */
export function checkAffiliateUrl(url: string, productUrl?: string | null): string | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return 'Link inválido.';
  }
  if (u.protocol !== 'https:') return 'O link precisa começar com https://.';
  if (u.username || u.password) return 'O link não pode conter usuário ou senha.';
  if (productUrl && !isAffiliateLink(url)) {
    try {
      const strip = (x: URL) => `${x.hostname}${x.pathname}`.replace(/\/+$/, '').toLowerCase();
      const p = new URL(productUrl);
      if (strip(u) === strip(p) && !u.search)
        return 'Este é o link comum do produto, não um link de afiliado.';
    } catch {
      /* link do produto inválido: validado em outro lugar */
    }
  }
  return null;
}

import { isAffiliateLink } from './radar-import';

// ─── Esquemas de entrada ───────────────────────────────────────────────────

const words = z
  .array(z.string().trim().min(1).max(60))
  .max(60)
  .transform((v) => [...new Set(v.map((x) => x.toLowerCase()))]);
const optInt = (min: number, max: number) => z.number().int().min(min).max(max).nullish();
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Cor no formato #rrggbb.');

export const slugify = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);

const templateField = z
  .string()
  .trim()
  .max(1500)
  .refine((t) => !t || templateProblems(t).length === 0, {
    message: 'O modelo precisa conter {{produto}}, {{preco_atual}} e {{link}}.',
  });

export const radarNicheInput = z.object({
  name: z.string().trim().min(2, 'Informe um nome.').max(60),
  color: color.default('#22d3ee'),
  keywords: words.default([]),
  excludeKeywords: words.default([]),
  requireKeywordMatch: z.boolean().default(true),
  categories: words.default([]),
  allowedConditions: words.default([]),
  blockedSellers: words.default([]),
  minDiscountPct: z.number().min(0).max(95).default(20),
  minPriceCents: optInt(0, 1_000_000_000),
  maxPriceCents: optInt(0, 1_000_000_000),
  maxSelected: optInt(1, 1000),
  autoApprove: z.boolean().default(false),
  messageTemplate: templateField.nullish(),
  minIntervalMinutes: optInt(0, 1440),
  maxPerHour: optInt(0, 1000),
  maxPerDay: optInt(0, 10_000),
  enabled: z.boolean().default(true),
});
export const radarNicheUpdate = radarNicheInput.partial();

export const radarDestinationInput = z
  .object({
    nicheId: z.string().uuid(),
    kind: z.enum(['GROUP', 'CHANNEL']),
    accountId: z.string().uuid('Escolha a instância.'),
    name: z.string().trim().min(2, 'Informe um nome.').max(80),
    jid: z.string().trim().max(120).nullish(),
    /** Link ou código de convite do canal. */
    invite: z.string().trim().max(200).nullish(),
    minIntervalMinutes: optInt(0, 1440),
    maxPerHour: optInt(0, 1000),
    maxPerDay: optInt(0, 10_000),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'GROUP') {
      if (!v.jid || !/^\d+(-\d+)?@g\.us$/.test(v.jid))
        ctx.addIssue({
          code: 'custom',
          path: ['jid'],
          message: 'Escolha um grupo da lista ou informe o endereço (…@g.us).',
        });
    } else if (!v.invite && !(v.jid && /@newsletter$/.test(v.jid))) {
      ctx.addIssue({
        code: 'custom',
        path: ['invite'],
        message: 'Informe o link do canal (ou o endereço …@newsletter).',
      });
    }
  });
export const radarDestinationUpdate = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  enabled: z.boolean().optional(),
  paused: z.boolean().optional(),
  minIntervalMinutes: optInt(0, 1440),
  maxPerHour: optInt(0, 1000),
  maxPerDay: optInt(0, 10_000),
});

const minuteOfDay = z.number().int().min(0).max(1440);
export const radarSettingsUpdate = z
  .object({
    paused: z.boolean(),
    minIntervalMinutes: z.number().int().min(0).max(1440),
    maxPerHour: z.number().int().min(0).max(1000),
    maxPerDay: z.number().int().min(0).max(10_000),
    allowedStartMin: minuteOfDay,
    allowedEndMin: minuteOfDay,
    timezone: z.string().max(60),
    maxAttempts: z.number().int().min(1).max(10),
    retryDelayMinutes: z.number().int().min(1).max(1440),
    maxDataAgeMinutes: z.number().int().min(5).max(10_080),
    dedupeDays: z.number().int().min(0).max(365),
    messageTemplate: templateField.refine((t) => t.length >= 10, 'Escreva o modelo da mensagem.'),
  })
  .partial()
  .refine(
    (v) => {
      if (!v.timezone) return true;
      try {
        new Intl.DateTimeFormat('pt-BR', { timeZone: v.timezone as string });
        return true;
      } catch {
        return false;
      }
    },
    { message: 'Fuso horário inválido.', path: ['timezone'] },
  );

const money = z.number().int().min(1).max(1_000_000_000);
export const radarProductInput = z.object({
  nicheId: z.string().uuid(),
  title: z.string().trim().min(3, 'Informe o nome do produto.').max(300),
  url: z.string().trim().url('Link do produto inválido.').max(2000),
  imageUrl: z.string().trim().url().max(2000).nullish(),
  priceCents: money,
  previousPriceCents: money.nullish(),
  category: z.string().trim().max(120).nullish(),
  sellerName: z.string().trim().max(120).nullish(),
  condition: z.string().trim().max(40).nullish(),
  /** Link de afiliado gerado por você (opcional na importação; sem ele a oferta fica aguardando o link). */
  affiliateUrl: z.string().trim().max(2000).nullish(),
});
export const radarProductImport = z.object({
  items: z.array(radarProductInput).min(1).max(100),
});

export const RADAR_OFFER_STATUS_LABEL = {
  PENDING_REVIEW: 'Aguardando aprovação',
  APPROVED: 'Aprovada',
  REJECTED: 'Rejeitada',
  BLOCKED: 'Bloqueada (dados insuficientes)',
  NEEDS_LINK: 'Aguardando link de afiliado',
  EXPIRED: 'Expirada',
} as const;
export type RadarOfferStatusValue = keyof typeof RADAR_OFFER_STATUS_LABEL;

export const RADAR_POST_STATUS_LABEL = {
  QUEUED: 'Na fila',
  SENDING: 'Enviando',
  SENT: 'Publicada',
  FAILED: 'Falhou',
  CANCELED: 'Cancelada',
  MANUAL: 'Publicação manual',
} as const;
export type RadarPostStatusValue = keyof typeof RADAR_POST_STATUS_LABEL;
