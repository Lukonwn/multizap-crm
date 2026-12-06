import type { RadarSettings } from '@multizap/database';

export interface LimitSet {
  minIntervalMinutes: number | null;
  maxPerHour: number | null;
  maxPerDay: number | null;
}

/** Uma publicação já feita (ou em andamento) que conta para os limites. */
export interface SentRef {
  at: Date;
  offerId: string;
  destinationId: string;
  nicheId: string;
}

export type Verdict = { ok: true } | { ok: false; reason: string; until: Date | null };

const HOUR = 3_600_000;

/** Minuto do dia e data (AAAA-MM-DD) no fuso informado. */
export function localParts(d: Date, timeZone: string): { minuteOfDay: number; dayKey: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return {
    minuteOfDay: Number(get('hour')) * 60 + Number(get('minute')),
    dayKey: `${get('year')}-${get('month')}-${get('day')}`,
  };
}

/** Dentro do horário permitido? início = fim significa "o dia todo"; início > fim atravessa a meia-noite. */
export function inAllowedWindow(
  s: Pick<RadarSettings, 'allowedStartMin' | 'allowedEndMin' | 'timezone'>,
  now: Date,
): { ok: true } | { ok: false; reason: string } {
  const { allowedStartMin: a, allowedEndMin: b } = s;
  if (a === b || (a <= 0 && b >= 1440)) return { ok: true };
  const m = localParts(now, s.timezone).minuteOfDay;
  const ok = a < b ? m >= a && m < b : m >= a || m < b;
  const hhmm = (x: number) =>
    `${String(Math.floor(x / 60) % 24).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
  return ok
    ? { ok: true }
    : { ok: false, reason: `Fora do horário permitido (${hhmm(a)}–${hhmm(b)}).` };
}

/**
 * Confere os três limites de um escopo (global, nicho ou destino) AO MESMO TEMPO.
 * `sent` = publicações do escopo. Para global/nicho, cada oferta conta uma vez (a mesma oferta indo para grupo e
 * canal é uma publicação só); o chamador já tira a oferta atual da lista.
 */
export function checkScope(
  label: string,
  limits: LimitSet,
  sent: SentRef[],
  now: Date,
  timeZone: string,
  distinctOffers: boolean,
): Verdict {
  const refs = distinctOffers ? firstByOffer(sent) : sent;
  const t = now.getTime();

  if (limits.minIntervalMinutes != null && limits.minIntervalMinutes > 0 && refs.length) {
    const last = Math.max(...refs.map((r) => r.at.getTime()));
    const until = last + limits.minIntervalMinutes * 60_000;
    if (t < until)
      return {
        ok: false,
        reason: `${label}: intervalo mínimo de ${limits.minIntervalMinutes} min entre publicações.`,
        until: new Date(until),
      };
  }
  if (limits.maxPerHour != null) {
    const inHour = refs.filter((r) => r.at.getTime() > t - HOUR).sort((x, y) => +x.at - +y.at);
    if (inHour.length >= limits.maxPerHour) {
      const idx = inHour.length - limits.maxPerHour;
      const until = limits.maxPerHour === 0 ? null : new Date(inHour[idx]!.at.getTime() + HOUR);
      return {
        ok: false,
        reason: `${label}: limite de ${limits.maxPerHour} por hora atingido.`,
        until,
      };
    }
  }
  if (limits.maxPerDay != null) {
    const today = localParts(now, timeZone);
    const inDay = refs.filter((r) => localParts(r.at, timeZone).dayKey === today.dayKey);
    if (inDay.length >= limits.maxPerDay)
      return {
        ok: false,
        reason: `${label}: limite diário de ${limits.maxPerDay} atingido.`,
        until: limits.maxPerDay === 0 ? null : new Date(t + (1440 - today.minuteOfDay) * 60_000),
      };
  }
  return { ok: true };
}

function firstByOffer(refs: SentRef[]): SentRef[] {
  const by = new Map<string, SentRef>();
  for (const r of refs) {
    const cur = by.get(r.offerId);
    if (!cur || r.at < cur.at) by.set(r.offerId, r);
  }
  return [...by.values()];
}
