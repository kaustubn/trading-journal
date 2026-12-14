import { deliveryContract, executionContract, isCalendarInstant } from './financialEngine';

export interface VerifiedWindow { id: number; start: number; end: number | null }
export interface AttemptBoundary { id: number; started_wall: string | null; ended_wall: string | null; status: string }

export function instantMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.includes('T') || !isCalendarInstant(raw) || !/(Z|[+-]\d\d:\d\d)$/.test(raw)) return null;
  // A JS Date discards fractional digits after milliseconds. Disputed ordering
  // must remain unknown when those digits contain actual source information.
  const fraction = /\.(\d+)(?:Z|[+-]\d\d:\d\d)$/.exec(raw)?.[1];
  if (fraction && /[1-9]/.test(fraction.slice(3))) return null;
  const value = Date.parse(raw);
  return Number.isFinite(value) ? value : null;
}

// The legacy table contains wall timestamps without offsets. Only an independently
// verified server binding may supply the missing offset; a browser cannot supply one.
export function verifiedAttemptWindows(ownerId: number, accountId: number, rows: readonly AttemptBoundary[]): VerifiedWindow[] | null {
  let configured: unknown;
  try { configured = JSON.parse(process.env.REPORT_ATTEMPT_WINDOWS || '[]'); } catch { return null; }
  if (!Array.isArray(configured)) return null;
  const local = (raw: string) => raw.replace(/(?:Z|[+-]\d\d:\d\d)$/, '').replace(/(?:\.0+|(?<=\.\d*[1-9])0+)$/, '');
  const windows: VerifiedWindow[] = [];
  for (const row of rows) {
    const matches = configured.filter(item => item?.ownerId === ownerId && item.accountId === accountId && item.attemptId === row.id);
    if (matches.length !== 1) return null;
    const rule = matches[0];
    const start = instantMs(rule.start), end = instantMs(rule.end);
    if (typeof rule.source !== 'string' || !rule.source.trim() || typeof rule.reference !== 'string' || !rule.reference.trim() || !row.started_wall || start === null ||
        local(rule.start) !== local(row.started_wall) || (row.ended_wall === null
          ? rule.end !== null || row.status !== 'active'
          : end === null || end <= start || local(rule.end) !== local(row.ended_wall))) return null;
    windows.push({ id: row.id, start, end });
  }
  return windows;
}

export function attemptAt(closeMs: number, declared: number | null, windows: readonly VerifiedWindow[]): number | null {
  const matches = windows.filter(w => w.start <= closeMs && (w.end === null || closeMs < w.end));
  if (matches.length !== 1 || (declared !== null && declared !== matches[0].id)) return null;
  return matches[0].id;
}

/** A reported symbol and its delivery evidence must identify the same tradable contract. */
export function executionDay(symbol: unknown, contract: unknown, close: number): string | null {
  if (typeof symbol !== 'string' || typeof contract !== 'string') return null;
  const delivery = executionContract(symbol, [{contract}]);
  return delivery ? exchangeDay(delivery, close) : null;
}

const exchangeClock = new Intl.DateTimeFormat('en-US', {
  timeZone:'America/Chicago', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', hourCycle:'h23'
});

const expiry2026: Record<string,number> = {
  // CME Equity Index Roll Dates (checked Dec 14, 2026): March contract trades across the December roll.
  // This only permits confirmed 2026 sessions. It does not expand the trading calendar to 2027.
  H2027: Date.parse('2027-03-19T13:30:00Z'),
  H2026: Date.parse('2026-03-20T13:30:00Z'), M2026: Date.parse('2026-06-18T13:30:00Z'),
  U2026: Date.parse('2026-09-18T13:30:00Z'), Z2026: Date.parse('2026-12-18T14:30:00Z')
};
const holidayWindows = [[101,102],[118,120],[215,217],[402,404],[524,526],[618,619],
  [703,705],[906,908],[1126,1128],[1224,1226],[1231,1231]];

/** Regular CME NQ/MNQ session date, for an observed execution only. Unsupported contracts,
 * weekly closure and 16:00–17:00 CT maintenance stay unallocated. */
export function exchangeDay(contract: unknown, close: number): string | null {
  if (!Number.isFinite(close)) return null;
  const parts = Object.fromEntries(exchangeClock.formatToParts(close).map(p => [p.type,Number(p.value)]));
  const date = new Date(Date.UTC(parts.year,parts.month-1,parts.day));
  // CME 2026 Globex holiday schedule and U.S. equity index expirations:
  // https://www.cmegroup.com/trading-hours.html
  // https://www.cmegroup.com/trading/equity-index/rolldates.html
  // Withhold holiday sessions until a product-specific exception is qualified.
  const delivery = deliveryContract(contract);
  const expiry = delivery && expiry2026[delivery.slice(-5)];
  if (parts.year !== 2026 || !expiry || close >= expiry) return null;
  const day = date.getUTCDay();
  if (parts.hour === 16 || day === 6 || (day === 0 && parts.hour < 17) || (day === 5 && parts.hour >= 17)) return null;
  if (parts.hour >= 17) date.setUTCDate(date.getUTCDate()+1);
  const label = date.toISOString().slice(0,10);
  const mmdd = Number(label.slice(5,7) + label.slice(8));
  if (!label.startsWith('2026-') || holidayWindows.some(([a,b]) => mmdd >= a && mmdd <= b)) return null;
  return label;
}
