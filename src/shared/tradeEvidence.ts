import { calculateTrade, executionContract, instrumentSpec } from './financialEngine';

export interface TradeFill { quantity: number; price: number; contract?: string; instantUtc?: string }
export type TradeSide = 'long' | 'short';
export interface ValuationEvidence { source: string; reference: string }

export function hasValuationEvidence(value: unknown): value is ValuationEvidence {
  if (!value || typeof value !== 'object') return false;
  const evidence = value as Partial<ValuationEvidence>;
  return typeof evidence.source === 'string' && evidence.source.trim().length > 0 &&
    typeof evidence.reference === 'string' && evidence.reference.trim().length > 0;
}

export interface ReportedPnl {
  value: number;
  basis: 'gross' | 'net' | 'unspecified';
  currency: string | null;
  provenance?: 'observed' | 'modeled';
  evidence?: ValuationEvidence;
}

export function tradeEvidence(
  symbol: string, side: TradeSide | null, entries: TradeFill[], exits: TradeFill[],
  broker: ReportedPnl[] = [], commissionCents?: number, exchangeFeeCents?: number,
  priceBasis: 'execution' | 'reference' = 'execution', slippageTicks?: number
) {
  const spec = instrumentSpec(symbol);
  const contract = executionContract(symbol, [...entries, ...exits]);
  const base = { contract, priceBasis, version: spec?.version ?? null, currency: spec?.currency ?? null, side, entries, exits, broker,
    commissionCents: commissionCents ?? null, exchangeFeeCents: exchangeFeeCents ?? null, slippageTicks: slippageTicks ?? null };
  const unavailable = (reason: string) => ({ ...base, grossCents: null, netCents: null, slippageCents: null, reason });
  if (!spec || !side) return unavailable('Instrument or direction unavailable');
  if (!entries.length || !exits.length) return unavailable('Incomplete executions');
  const valid = (f: TradeFill) => f && Number.isSafeInteger(f.quantity) && f.quantity > 0 &&
    Number.isFinite(f.price) && f.price > 0;
  if (!entries.every(valid) || !exits.every(valid)) return unavailable('Invalid fill');
  const total = (fills: TradeFill[]) => fills.reduce((n, f) => n + f.quantity, 0);
  if (!Number.isSafeInteger(total(entries)) || total(entries) !== total(exits)) return unavailable('Unmatched quantity');

  if (!contract && (priceBasis === 'execution' || [...entries, ...exits].some(f => f.contract !== undefined)))
    return unavailable('Execution fills require one matching delivery contract with a four-digit year');

  // Pair actual execution lots. A displayed average can fall between two valid ticks.
  let i = 0, j = 0, entryLeft = entries[0].quantity, exitLeft = exits[0].quantity;
  let gross = 0n, slippage = 0n;
  while (i < entries.length && j < exits.length) {
    const quantity = Math.min(entryLeft, exitLeft);
    const part = calculateTrade({ symbol: contract ?? symbol, priceBasis, side, entry: entries[i].price, quantity,
      exits: [{ price: exits[j].price, quantity }], slippageTicks });
    if (!part.ok) return unavailable(part.reason);
    gross += BigInt(part.grossCents);
    if (part.slippageCents !== null) slippage += BigInt(part.slippageCents);
    entryLeft -= quantity;
    exitLeft -= quantity;
    if (!entryLeft) entryLeft = entries[++i]?.quantity ?? 0;
    if (!exitLeft) exitLeft = exits[++j]?.quantity ?? 0;
  }
  const costs = [commissionCents, exchangeFeeCents];
  if (costs.some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0))) return unavailable('Invalid costs');
  // Charge whole-trade fees exactly once after the lot pairs are aggregated.
  const unknownSlippage = priceBasis === 'reference' && slippageTicks === undefined;
  const net = unknownSlippage || commissionCents === undefined || exchangeFeeCents === undefined
    ? null : gross - BigInt(commissionCents) - BigInt(exchangeFeeCents) - slippage;
  if (![gross, slippage, net ?? 0n].every(n => Number.isSafeInteger(Number(n)))) return unavailable('Amount outside supported range');
  return { ...base, grossCents: Number(gross), netCents: net === null ? null : Number(net), slippageCents: unknownSlippage ? null : Number(slippage), reason: null };
}

export function accountGross(evidence: ReturnType<typeof tradeEvidence>, currency: unknown) {
  return evidence.priceBasis === 'execution' && evidence.contract !== null && evidence.grossCents !== null && evidence.currency === currency ? evidence.grossCents / 100 : null;
}

/**
 * Estimated gross P&L for trades the versioned engine cannot value (no spec, no delivery month).
 * price difference × quantity × multiplier, in the account currency. Labelled 'estimated', never
 * merged into gross/net evidence. Returns null when the multiplier's currency differs from the account.
 */
export function estimatedGross(evidence: ReturnType<typeof tradeEvidence>, symbol: string,
    accountCurrency: unknown, multiplier: number) {
  const { side, entries, exits } = evidence;
  if (!side || !entries.length || !exits.length) return null;
  const spec = instrumentSpec(symbol);
  if (spec && spec.currency !== accountCurrency) return null;
  const qty = (f: TradeFill[]) => f.reduce((n, x) => n + x.quantity, 0);
  const ok = (f: TradeFill) => Number.isFinite(f.quantity) && f.quantity > 0 && Number.isFinite(f.price) && f.price > 0;
  if (!entries.every(ok) || !exits.every(ok) || qty(entries) !== qty(exits)) return null;
  const mult = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
  const value = (exits.reduce((n, f) => n + f.price * f.quantity, 0) - entries.reduce((n, f) => n + f.price * f.quantity, 0))
    * mult * (side === 'short' ? -1 : 1);
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) ? cents / 100 : null;
}
