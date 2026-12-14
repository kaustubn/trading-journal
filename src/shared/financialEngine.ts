/** CME outright Nasdaq futures. Monetary outputs are integer cents in settlement currency. */
export interface InstrumentSpec {
  readonly root: 'NQ' | 'MNQ';
  readonly version: string;
  readonly currency: 'USD';
  readonly tickSize: number;
  readonly pointValue: number;
  readonly tickValueCents: number;
}

const specs = Object.freeze({
  NQ: Object.freeze({root: 'NQ', currency: 'USD', version: 'CME-NQ-v1', tickSize: 0.25, pointValue: 20, tickValueCents: 500} as const),
  MNQ: Object.freeze({root: 'MNQ', currency: 'USD', version: 'CME-MNQ-v1', tickSize: 0.25, pointValue: 2, tickValueCents: 50} as const),
});

export function instrumentSpec(symbol: unknown): InstrumentSpec | null {
  if (typeof symbol !== 'string') return null;
  const match = /^(?:CME(?:_MINI)?:)?(MNQ|NQ)(?:[HMUZ](?:\d{1,2}|[1-9]\d{3})|1!)?$/.exec(symbol.trim().toUpperCase());
  return match ? specs[match[1] as keyof typeof specs] : null;
}

// Keep other journal instruments available while rejecting invalid Nasdaq delivery labels.
export function malformedDeliverySymbol(symbol: unknown): boolean {
  return typeof symbol === 'string' && /^(?:CME(?:_MINI)?:)?(?:MNQ|NQ)[A-Z]\d/i.test(symbol.trim())
    && !instrumentSpec(symbol);
}

/** An archival identity needs a delivery month and an unambiguous year. */
export function deliveryContract(symbol: unknown): string | null {
  if (typeof symbol !== 'string') return null;
  return /^(?:CME(?:_MINI)?:)?((?:MNQ|NQ)[HMUZ][1-9]\d{3})$/.exec(symbol.trim().toUpperCase())?.[1] ?? null;
}

export function executionContract(symbol: string, fills: readonly { contract?: string }[]): string | null {
  const declared = deliveryContract(symbol);
  const root = instrumentSpec(symbol)?.root;
  let resolved = declared;
  for (const fill of fills) {
    const contract = fill?.contract === undefined ? declared : deliveryContract(fill?.contract);
    if (!contract || instrumentSpec(contract)?.root !== root || (resolved && resolved !== contract)) return null;
    // An abbreviated dated symbol can constrain a supplied full identifier.
    const short = /([HMUZ])(\d{1,2})$/.exec(symbol.trim().toUpperCase());
    if (short && (contract.slice(-5, -4) !== short[1] || !contract.endsWith(short[2]))) return null;
    resolved = contract;
  }
  return resolved;
}

export interface TradeInput {
  symbol: string;
  side: 'long' | 'short';
  entry: number;
  quantity: number;
  entryContract?: string;
  exits: readonly { price: number; quantity: number; contract?: string }[];
  /** Aggregate costs in cents for all contract-sides, including entry and all exits. */
  commissionCents?: number;
  exchangeFeeCents?: number;
  /** Total adverse ticks per contract, applied only to reference prices. */
  slippageTicks?: number;
  priceBasis?: 'execution' | 'reference';
}

const unavailable = (reason: string) => ({ok: false as const, reason});
const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const positiveWhole = (v: unknown): v is number => whole(v) && v > 0;
const safe = (v: bigint) => v >= -BigInt(Number.MAX_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER);

export function calculateTrade(t: TradeInput) {
  const spec = instrumentSpec(t?.symbol);
  if (!spec) return unavailable('Unverified instrument');
  if (t.side !== 'long' && t.side !== 'short') return unavailable('Missing direction');
  if (!positiveWhole(t.quantity) || !Array.isArray(t.exits) || !t.exits.length) return unavailable('Invalid quantity or exits');
  const basis = t.priceBasis === undefined ? 'execution' : t.priceBasis;
  const contract = executionContract(t.symbol, [{contract: t.entryContract}, ...t.exits]);
  if (!contract && (basis === 'execution' || t.entryContract !== undefined || t.exits.some(x => x?.contract !== undefined)))
    return unavailable('Execution fills require one matching delivery contract with a four-digit year');
  const ticks = (price: number) => typeof price === 'number' ? price / spec.tickSize : NaN;
  const entry = ticks(t.entry);
  if (!positiveWhole(entry)) return unavailable('Entry requires an on-grid execution price');
  let closed = 0n;
  let tickContracts = 0n;
  for (const exit of t.exits) {
    const exitTicks = ticks(exit?.price);
    if (!positiveWhole(exitTicks) || !positiveWhole(exit?.quantity)) return unavailable('Invalid exit price or quantity');
    closed += BigInt(exit.quantity);
    tickContracts += (BigInt(exitTicks) - BigInt(entry)) * BigInt(exit.quantity);
  }
  if (closed !== BigInt(t.quantity)) return unavailable('Exit quantities must balance');
  const gross = tickContracts * BigInt(t.side === 'long' ? spec.tickValueCents : -spec.tickValueCents);
  const costs = [t.commissionCents, t.exchangeFeeCents];
  if (costs.some(v => v !== undefined && !whole(v))) return unavailable('Costs must be nonnegative integer cents');
  const slip = t.slippageTicks === undefined ? 0 : t.slippageTicks;
  if ((basis !== 'execution' && basis !== 'reference') || !whole(slip) || (basis === 'execution' && slip !== 0))
    return unavailable('Invalid execution or modeled slippage basis');
  const slippage = BigInt(slip) * closed * BigInt(spec.tickValueCents);
  const fees = t.commissionCents === undefined || t.exchangeFeeCents === undefined ? null : BigInt(t.commissionCents) + BigInt(t.exchangeFeeCents);
  const net = fees === null || (basis === 'reference' && t.slippageTicks === undefined) ? null : gross - fees - slippage;
  if (![gross, slippage, fees ?? 0n, net ?? 0n].every(safe)) return unavailable('Amount exceeds exact cent range');
  return {ok: true as const, version: spec.version, currency: spec.currency, contract, priceBasis: basis, grossCents: Number(gross),
    feesCents: fees === null ? null : Number(fees), slippageCents: basis === 'reference' && t.slippageTicks === undefined ? null : Number(slippage),
    netCents: net === null ? null : Number(net)};
}

export type Currency = 'USD' | 'CAD' | 'INR';
export interface FxQuote { from: Currency; to: Currency; rate: string; asOf: string; source: string }

/**
 * A real calendar date or instant: YYYY-MM-DD, optionally THH:MM[:SS[.fff]] with Z or ±HH:MM.
 * Date.parse silently rolls impossible values forward (2026-02-30 → 2026-03-02, 24:00 → next day);
 * every component is therefore checked explicitly (Mission 003 finding: FX dates normalized impossible dates).
 */
export function isCalendarInstant(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-](\d{2}):(\d{2})))?$/.exec(value);
  if (!m) return false;
  const [, y, mo, d, h, mi, s, , oh, om] = m;
  const year = Number(y), month = Number(mo), day = Number(d);
  if (month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > daysInMonth) return false;
  if (h !== undefined && (Number(h) > 23 || Number(mi) > 59 || (s !== undefined && Number(s) > 59))) return false;
  if (oh !== undefined && (Number(oh) > 23 || Number(om) > 59)) return false;
  return true;
}

/** Input/output currencies each use two minor-unit digits. Round once, ties away from zero. */
export function convertCents(cents: number, from: Currency, to: Currency, quote?: FxQuote) {
  const currencies = ['USD', 'CAD', 'INR'];
  if (!Number.isSafeInteger(cents) || !currencies.includes(from) || !currencies.includes(to)) return unavailable('Unsupported currency or amount');
  if (from === to) return {ok: true as const, cents, currency: to};
  if (!quote || quote.from !== from || quote.to !== to || typeof quote.source !== 'string' || !quote.source.trim() ||
      !isCalendarInstant(quote.asOf) || typeof quote.rate !== 'string' ||
      !/^\d{1,10}(?:\.\d{1,12})?$/.test(quote.rate)) return unavailable('A dated directional FX quote is required');
  const [units, fraction = ''] = quote.rate.split('.');
  const numerator = BigInt(units + fraction);
  if (numerator === 0n) return unavailable('FX rate must be positive');
  const denominator = 10n ** BigInt(fraction.length);
  const magnitude = BigInt(Math.abs(cents)) * numerator;
  const result = ((2n * magnitude + denominator) / (2n * denominator)) * BigInt(Math.sign(cents));
  if (!safe(result)) return unavailable('Converted amount exceeds exact cent range');
  return {ok: true as const, cents: Number(result), currency: to, source: quote.source, asOf: quote.asOf};
}

/** Realized net divided by the planned stop's price risk. Never use a generic multiplier or an FX assumption. */
export function journalR(row: {symbol?:unknown;delivery_contract?:unknown;currency?:unknown;
    entry_price?:unknown;stop_loss?:unknown;quantity?:unknown;side?:unknown}, net: number|null) {
  const contract=deliveryContract(row.delivery_contract);
  const side=row.side, quantity=Number(row.quantity);
  if (net==null || !Number.isFinite(net) || !contract || typeof row.symbol!=='string' ||
      (side!=='long' && side!=='short') || !row.stop_loss) return null;
  const risk=calculateTrade({symbol:row.symbol,entryContract:contract,entry:Number(row.entry_price),
    side,quantity,exits:[{price:Number(row.stop_loss),quantity,contract}]});
  if(!risk.ok || risk.currency!==row.currency || risk.grossCents>=0) return null;
  const cents=Math.round(net*100);
  return Number.isSafeInteger(cents) && cents/100===net ? cents/(-risk.grossCents) : null;
}
