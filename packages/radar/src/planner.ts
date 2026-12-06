import type { PrismaClient, RadarSettings } from '@multizap/database';
import { inAllowedWindow, localParts } from './limits';
import { getSettings } from './settings';
import { PublishingEngine } from './publishing';
import { RadarError } from './affiliate';

const MIN = 60_000;
const SEARCH_LIMIT_MIN = 7 * 24 * 60;

type PlanSettings = Pick<
  RadarSettings,
  | 'minIntervalMinutes'
  | 'maxPerHour'
  | 'maxPerDay'
  | 'allowedStartMin'
  | 'allowedEndMin'
  | 'timezone'
>;

/** Alguma janela de 1 h (< 1 h entre o primeiro e o último) passaria do limite com `c` incluído? */
function hourViolation(times: number[], c: number, max: number): boolean {
  const all = [...times, c].sort((a, b) => a - b);
  for (let i = 0; i < all.length; i++) {
    let n = 0;
    for (let j = i; j < all.length && all[j]! - all[i]! < 60 * MIN; j++) n++;
    if (n > max) return true;
  }
  return false;
}

/**
 * Distribui `count` publicações (uma por oferta) no tempo, respeitando intervalo mínimo, limite por hora,
 * limite por dia e horário permitido, considerando o que já está ocupado (`busy`: instantes de
 * publicações já enviadas ou na fila). Escopo global; limites próprios de nicho/destino continuam
 * valendo no envio e podem atrasar um pouco além da previsão. Devolve null quando nada cabe em 7 dias.
 */
export function planSlots(
  count: number,
  busy: Date[],
  s: PlanSettings,
  now: Date,
): (Date | null)[] {
  const times = busy.map((d) => d.getTime());
  const out: (Date | null)[] = [];
  const startMin = Math.ceil(now.getTime() / MIN);
  let from = startMin;
  for (let k = 0; k < count; k++) {
    let found: number | null = null;
    for (let m = from; m < startMin + SEARCH_LIMIT_MIN; m++) {
      const c = m * MIN;
      const d = new Date(c);
      if (!inAllowedWindow(s, d).ok) continue;
      if (times.some((t) => Math.abs(t - c) < s.minIntervalMinutes * MIN)) continue;
      if (s.maxPerHour > 0 && hourViolation(times, c, s.maxPerHour)) continue;
      if (s.maxPerDay > 0) {
        const day = localParts(d, s.timezone).dayKey;
        const sameDay = times.filter((t) => localParts(new Date(t), s.timezone).dayKey === day);
        if (sameDay.length >= s.maxPerDay) continue;
      }
      found = c;
      break;
    }
    if (found === null) {
      out.push(null);
      continue;
    }
    times.push(found);
    out.push(new Date(found));
    from = found / MIN; // mantém a ordem: a próxima nunca sai antes desta
  }
  return out;
}

export interface ScheduleItem {
  offerId: string;
  title: string;
  at: string | null;
  scheduled: boolean;
  reason: string | null;
}

/** "Programar tudo": distribui as ofertas aprovadas na fila, uma por vez, nos horários que os limites permitem. */
export async function scheduleAll(
  prisma: PrismaClient,
  publishing: PublishingEngine,
  input: { offerIds?: string[]; destinationIds?: string[]; dryRun?: boolean },
  now = new Date(),
): Promise<{ items: ScheduleItem[]; scheduled: number }> {
  const settings = await getSettings(prisma);
  const offers = await prisma.radarOffer.findMany({
    where: {
      status: 'APPROVED',
      posts: { none: { status: { in: ['QUEUED', 'SENDING', 'MANUAL'] } } },
      ...(input.offerIds && { id: { in: input.offerIds } }),
    },
    orderBy: { createdAt: 'asc' },
    take: 200,
    include: { product: true, niche: { include: { destinations: true } } },
  });
  if (!offers.length)
    throw new RadarError('NOTHING_TO_SCHEDULE', 'Não há ofertas aprovadas para programar.');

  const day = new Date(now.getTime() - 2 * 86_400_000);
  const used = await prisma.radarPost.findMany({
    where: {
      OR: [
        { status: 'QUEUED', scheduledFor: { gt: day } },
        { status: { in: ['SENDING', 'SENT'] }, sendStartedAt: { gt: day } },
      ],
    },
    select: { offerId: true, status: true, scheduledFor: true, sendStartedAt: true },
  });
  // Uma oferta conta uma vez, mesmo indo para grupo e canal.
  const byOffer = new Map<string, Date>();
  for (const p of used) {
    const at = p.status === 'QUEUED' ? p.scheduledFor : p.sendStartedAt!;
    if (!byOffer.has(p.offerId)) byOffer.set(p.offerId, at);
  }
  const slots = planSlots(offers.length, [...byOffer.values()], settings, now);

  const items: ScheduleItem[] = [];
  let scheduled = 0;
  for (const [i, offer] of offers.entries()) {
    const at = slots[i] ?? null;
    const base = { offerId: offer.id, title: offer.product.title, at: at?.toISOString() ?? null };
    const dests = offer.niche.destinations.filter(
      (d) => d.enabled && (!input.destinationIds || input.destinationIds.includes(d.id)),
    );
    let reason: string | null = null;
    if (!dests.length) reason = 'O nicho não tem destino ativo.';
    else if (!at) reason = 'Não cabe nos próximos 7 dias com os limites atuais.';
    else if (at.getTime() - offer.product.fetchedAt.getTime() > settings.maxDataAgeMinutes * MIN)
      reason = `O horário previsto passa do prazo de validade do preço (${Math.round(settings.maxDataAgeMinutes / 60)} h). Aumente o prazo em Limites ou reconfirme o preço mais tarde.`;
    if (reason) {
      items.push({ ...base, scheduled: false, reason });
      continue;
    }
    if (!input.dryRun) {
      await publishing.enqueue(
        offer.id,
        dests.map((d) => d.id),
        { scheduledFor: at! },
      );
      scheduled++;
    }
    items.push({ ...base, scheduled: !input.dryRun, reason: null });
  }
  return { items, scheduled };
}
