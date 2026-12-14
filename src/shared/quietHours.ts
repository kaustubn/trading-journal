// Quiet hours for phone alerts (2026-11-28): no market news pings while the user sleeps.
// A window is two wall-clock times in the user's time zone; it may cross midnight (22:00 -> 05:00).
// from === to means "never quiet" (an empty window), not "always quiet".

export interface Quiet { from: string; to: string; tz: string }

export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// 'BC' = British Columbia since March 2026: fixed UTC-7 all year. The tz database (2026a) still moves
// America/Vancouver to UTC-8 in winter, so it would be an hour off. Same convention as accounts.timezone.
const zone = (tz: string) => (tz === 'BC' ? 'Etc/GMT+7' : tz);

/** 'BC' or a real IANA time zone name this runtime knows (e.g. America/New_York). */
export function validTz(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz || tz.length > 40) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone(tz) }); return true; } catch { return false; }
}

/** Wall-clock "HH:MM" of an instant in a time zone. */
export function wallTime(now: number, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: zone(tz), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
  const h = parts.find(p => p.type === 'hour')?.value ?? '00', m = parts.find(p => p.type === 'minute')?.value ?? '00';
  return `${h}:${m}`;
}

/** True when `now` falls inside the quiet window [from, to) in the window's time zone. */
export function isQuiet(now: number, q: Quiet | null | undefined): boolean {
  if (!q || !TIME_RE.test(q.from) || !TIME_RE.test(q.to) || !validTz(q.tz) || q.from === q.to) return false;
  const t = wallTime(now, q.tz);
  return q.from < q.to ? t >= q.from && t < q.to : t >= q.from || t < q.to;
}
