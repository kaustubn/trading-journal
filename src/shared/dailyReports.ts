import { convertCents, deliveryContract, instrumentSpec, type FxQuote } from './financialEngine';
import { hasValuationEvidence } from './tradeEvidence';

type Basis = 'gross' | 'net';
export interface DailyInput {
  account_id: number;
  trade_date: string;
  currency: string | null;
  settlement_currency: string | null;
  delivery_contract: string | null;
  price_basis: string | null;
  gross_cents: unknown;
  net_cents: unknown;
  broker: unknown;
  /** Stored trades.pnl scalar (account currency). Unverified display only; never confirmed. */
  legacy_pnl?: unknown;
  /** Labelled estimate kept in financial_evidence.pnlEstimate.value. Unverified display only. */
  estimate_pnl?: unknown;
  /** Currency the estimate was made in; an estimate in another currency is never shown. */
  estimate_currency?: unknown;
  valuationInstant?: string;
  /** Projection already converted to account currency and grouped by trade/date. */
  resolved?: {gross:bigint|null;net:bigint|null};
  fx_quote?: FxQuote & { evidence?: unknown };
}

export function confirmedCents(row: DailyInput, basis: Basis): bigint | null {
  if (!row.currency || !['USD','CAD','INR'].includes(row.currency) || row.price_basis === 'reference' || row.price_basis === 'unverified') return null;
  if (row.resolved) return row.resolved[basis];
  const calculated = basis === 'gross' ? row.gross_cents : row.net_cents;
  const amounts = new Set<number>();
  const spec = instrumentSpec(deliveryContract(row.delivery_contract));
  if (row.price_basis === 'execution' && spec && row.settlement_currency === spec.currency &&
      typeof calculated === 'number' && Number.isSafeInteger(calculated)) {
    if (row.currency === spec.currency) amounts.add(calculated);
    else if ((row.currency === 'CAD' || row.currency === 'INR') && row.fx_quote &&
        hasValuationEvidence(row.fx_quote.evidence) && row.fx_quote.evidence.source === row.fx_quote.source &&
        typeof row.fx_quote.asOf === 'string' && (row.valuationInstant === undefined
          ? row.fx_quote.asOf.slice(0, 10) === row.trade_date
          : row.fx_quote.asOf.includes('T') && /(?:Z|[+-]\d\d:\d\d)$/.test(row.fx_quote.asOf) &&
            Number.isFinite(Date.parse(row.fx_quote.asOf)) && Date.parse(row.fx_quote.asOf) <= Date.parse(row.valuationInstant) &&
            new Date(row.fx_quote.asOf).toISOString().slice(0,10) === new Date(row.valuationInstant).toISOString().slice(0,10))) {
      const converted = convertCents(calculated, spec.currency, row.currency, row.fx_quote);
      if (converted.ok) amounts.add(converted.cents);
    }
  }
  if (Array.isArray(row.broker)) {
    for (const report of row.broker) {
      if (report?.currency !== row.currency || report.basis !== basis || report.provenance !== 'observed' || !hasValuationEvidence(report.evidence)) continue;
      if (typeof report.value !== 'number') return null;
      const minor = Math.round(report.value * 100);
      if (!Number.isSafeInteger(minor) || minor / 100 !== report.value) return null;
      amounts.add(minor);
    }
  }
  // Conflicting same-basis evidence requires reconciliation.
  return amounts.size === 1 ? BigInt([...amounts][0]) : null;
}

// A stored or estimated scalar in account-currency cents, when it is a finite number.
function storedCents(value: unknown): bigint | null {
  const v = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const minor = Math.round(v * 100);
  return Number.isSafeInteger(minor) ? BigInt(minor) : null;
}

export function reportMoney(total: bigint, missing: number) {
  if (missing) return null;
  const value = Number(total) / 100;
  return Number.isSafeInteger(Number(total)) && BigInt(Math.round(value * 100)) === total ? value : null;
}

// Currency-scale averages use integer division with ties rounded away from zero.
export function averageMoney(cents: bigint, count: number) {
  if (!count) return null;
  const magnitude = cents < 0n ? -cents : cents;
  const divisor = BigInt(count);
  const rounded = (2n * magnitude + divisor) / (2n * divisor);
  return reportMoney(cents < 0n ? -rounded : rounded,0)?.toFixed(2) ?? null;
}

// For existing consumers of confirmed report numbers. Reject sub-cent and unsafe values.
export function reportAmounts(values: readonly number[]) {
  let cents=0n;
  for (const value of values) {
    const minor=Math.round(value*100);
    if (!Number.isSafeInteger(minor) || minor/100!==value) throw new RangeError('Report amount lacks exact cents');
    cents+=BigInt(minor);
  }
  const total=reportMoney(cents,0), mean=averageMoney(cents,values.length);
  if (total===null) throw new RangeError('Report total outside currency precision');
  return {total,mean:mean===null ? null : Number(mean)};
}

export function dailyReports(trades: readonly DailyInput[], events: readonly {
  account_id: number; trade_date: string; currency: string | null; type: string;
}[]) {
  function day(row: Pick<DailyInput, 'account_id' | 'trade_date' | 'currency'>) {
    return { account_id: row.account_id, trade_date: row.trade_date, currency: row.currency,
      currency_conflict: false, trade_count: 0, gross: 0n, net: 0n, gross_missing: 0, net_missing: 0,
      wins: 0, losses: 0, blown: false, event: undefined as string | undefined,
      // Unverified channel: ONLY trades without a confirmed net, with the basis of each figure disclosed.
      // Displayed separately and labelled; never part of confirmed totals, risk or loss limits.
      shown: 0n, shown_missing: 0, unverified_count: 0, bases: new Set<'gross' | 'estimate' | 'stored'>() };
  }
  const days = new Map<string, ReturnType<typeof day>>();
  function get(row: Pick<DailyInput, 'account_id' | 'trade_date' | 'currency'>) {
    const key = row.account_id + '/' + row.trade_date;
    let result = days.get(key);
    if (!result) { result = day(row); days.set(key, result); }
    if (result.currency !== row.currency) result.currency_conflict = true;
    return result;
  }
  for (const trade of trades) {
    if (trade.price_basis === 'reference') continue;
    const d = get(trade);
    d.trade_count++;
    const gross = confirmedCents(trade, 'gross'), net = confirmedCents(trade, 'net');
    if (gross === null) d.gross_missing++; else d.gross += gross;
    if (net === null) d.net_missing++;
    else {
      d.net += net;
      if (net > 0n) d.wins++;
      if (net < 0n) d.losses++;
    }
    if (net === null) {
      // Best available unconfirmed figure for this trade, in order: verified gross (net unknown), a labelled
      // estimate made in the account currency, the stored scalar. Its basis is recorded, never blended silently.
      const estimate = trade.estimate_currency == null || trade.estimate_currency === trade.currency
        ? storedCents(trade.estimate_pnl) : null;
      const figure = gross !== null ? { v: gross, b: 'gross' as const }
        : estimate !== null ? { v: estimate, b: 'estimate' as const }
        : (() => { const s = storedCents(trade.legacy_pnl); return s === null ? null : { v: s, b: 'stored' as const }; })();
      if (figure === null) d.shown_missing++;
      else { d.shown += figure.v; d.unverified_count++; d.bases.add(figure.b); }
    }
  }
  for (const event of events) {
    const d = get(event);
    d.blown ||= event.type === 'blown';
    d.event = d.blown ? 'blown' : event.type;
  }
  return [...days.values()].map(({ gross, net, wins, losses, shown, shown_missing, bases, ...day }) => {
    const net_pnl = reportMoney(net, day.net_missing || Number(day.currency_conflict));
    // Sum of the unconfirmed trades only (confirmed nets are not blended in). Unknown if any such trade
    // has no figure at all, or the day mixes currencies.
    const unverified_pnl = net_pnl === null && day.unverified_count > 0
      ? reportMoney(shown, shown_missing || Number(day.currency_conflict)) : null;
    const unverified_basis = unverified_pnl === null ? null
      : bases.size === 1 ? [...bases][0] : 'mixed' as const;
    return { ...day, currency: day.currency_conflict ? null : day.currency,
      unverified_pnl, unverified_basis,
      gross_pnl: reportMoney(gross, day.gross_missing || Number(day.currency_conflict)), net_pnl,
      daily_pnl: net_pnl, pnl_basis: 'net' as const,
      wins: day.net_missing || day.currency_conflict ? null : wins,
      losses: day.net_missing || day.currency_conflict ? null : losses };
  });
}
