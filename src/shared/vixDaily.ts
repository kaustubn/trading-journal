// Daily VIX close (Cboe Volatility Index, St. Louis Fed series VIXCLS: fred.stlouisfed.org/series/VIXCLS),
// used as a volatility-regime label on the chart (2026-11-28). Free, one value per US trading day.
// A day's close counts only from 16:15 New York time that day (Cboe's VIX close), so replay never sees
// a close before it existed.

export type VixRow = [string, number];   // [YYYY-MM-DD, close]

/** FRED CSV ("observation_date,VIXCLS" then "2026-11-02,21.15"; missing days are "." or empty). */
export function parseFredVix(csv: string): VixRow[] {
  const out: VixRow[] = [];
  for (const line of csv.split(/\r?\n/).slice(1)) {
    const [d, v] = line.split(',');
    const n = Number(v);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d ?? '') && v && v !== '.' && Number.isFinite(n) && n > 0) out.push([d, n]);
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

const ny = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** New York date (YYYY-MM-DD) and minutes after midnight of an instant. */
export function nyDateMin(ms: number): { date: string; min: number } {
  const p = Object.fromEntries(ny.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) };
}

/** The latest close known at instant `ms` (rows sorted by date), or null. */
export function vixAt(rows: VixRow[], ms: number): { date: string; close: number } | null {
  if (!rows.length) return null;
  const { date, min } = nyDateMin(ms);
  const sameDayOk = min >= 16 * 60 + 15;
  let lo = 0, hi = rows.length - 1, best = -1;
  while (lo <= hi) {                                  // last row with day < date (or <= date after 16:15)
    const m = (lo + hi) >> 1;
    const ok = sameDayOk ? rows[m][0] <= date : rows[m][0] < date;
    if (ok) { best = m; lo = m + 1; } else hi = m - 1;
  }
  return best < 0 ? null : { date: rows[best][0], close: rows[best][1] };
}

/** Plain-language regime for a VIX level. */
export function vixRegime(v: number): 'calm' | 'normal' | 'elevated' | 'stressed' {
  return v < 15 ? 'calm' : v < 20 ? 'normal' : v < 25 ? 'elevated' : 'stressed';
}
