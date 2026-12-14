import { calculateTrade, type TradeInput } from './financialEngine';
import { hasValuationEvidence, type ValuationEvidence } from './tradeEvidence';

type Provenance = 'observed' | 'modeled';
type Basis = 'gross' | 'net' | 'unknown';

export interface ReportedAmount {
  cents: number;
  currency: string | null;
  basis: Basis;
  /** Omitted on historical inputs when their valuation source is unknown. */
  provenance?: Provenance;
  evidence?: ValuationEvidence;
}

export interface ReconciliationRow {
  /** A caller-local reference. Use synthetic or blinded references in shareable output. */
  reference: string;
  trade: (TradeInput & { costProvenance?: Provenance; priceEvidence?: ValuationEvidence; costEvidence?: ValuationEvidence }) | null;
  stored: ReportedAmount | null;
  broker: ReportedAmount | null;
}

type Calculation = Extract<ReturnType<typeof calculateTrade>, { ok: true }>;
type Status = 'match' | 'difference' | 'modeled' | 'indeterminate';

function compare(amount: ReportedAmount | null, calc: Calculation | null,
  costProvenance: Provenance | null, priceEvidence: unknown, costEvidence: unknown, calculationIssue: string) {
  const reported = amount && { ...amount };
  function result(status: Status, reason: string, differenceCents: number | null = null) {
    return { status, reason, reported, differenceCents };
  }

  if (!calc) return result('indeterminate', calculationIssue);
  if (!amount) return result('indeterminate', 'reported amount unavailable');
  if (!Number.isSafeInteger(amount.cents)) return result('indeterminate', 'invalid reported minor units');
  if (amount.currency !== calc.currency) return result('indeterminate', 'missing or different currency');
  if (amount.basis !== 'gross' && amount.basis !== 'net') return result('indeterminate', 'unknown P&L basis');
  if (amount.provenance !== 'observed' && amount.provenance !== 'modeled')
    return result('indeterminate', 'reported valuation provenance unavailable');

  if (amount.provenance === 'observed' && !hasValuationEvidence(amount.evidence))
    return result('indeterminate', 'reported observation source unavailable');
  if (calc.priceBasis === 'execution' && !hasValuationEvidence(priceEvidence))
    return result('indeterminate', 'execution price observation source unavailable');

  const net = amount.basis === 'net';
  const calculated = net ? calc.netCents : calc.grossCents;
  if (calculated === null) return result('indeterminate', 'incomplete valuation');
  if (net && costProvenance !== 'observed' && costProvenance !== 'modeled')
    return result('indeterminate', 'cost provenance unavailable');
  if (net && costProvenance === 'observed' && !hasValuationEvidence(costEvidence))
    return result('indeterminate', 'observed cost source unavailable');

  // Positive means the calculation exceeds the reported amount.
  const delta = calculated - amount.cents;
  if (!Number.isSafeInteger(delta)) return result('indeterminate', 'difference outside safe range');
  if (calc.priceBasis === 'reference' || amount.provenance === 'modeled' || (net && costProvenance === 'modeled'))
    return result('modeled', 'comparison includes modeled evidence', delta);

  return delta === 0 ? result('match', 'observed values agree on declared basis', 0)
    : result('difference', 'observed values conflict on declared basis', delta);
}

/** Offline shadow calculation. No SQL, environment, clock, logging or persistence. */
export function reconcileTrades(rows: readonly ReconciliationRow[]) {
  return rows.map(({ reference, trade, stored, broker }) => {
    const priceBasis = trade?.priceBasis ?? null;
    const costProvenance = trade?.costProvenance ?? null;
    // This audit requires an explicit price source even though ordinary engine callers default to executions.
    const calculation = trade && priceBasis !== null ? calculateTrade(trade) : null;
    const calculated = calculation?.ok ? calculation : null;
    const issue = calculation && !calculation.ok ? calculation.reason :
      trade ? 'price provenance unavailable' : 'missing trade evidence';
    return {
      reference, priceBasis, costProvenance,
      priceEvidence: trade?.priceEvidence ?? null, costEvidence: trade?.costEvidence ?? null,
      calculated: calculated && { ...calculated, costProvenance },
      stored: compare(stored, calculated, costProvenance, trade?.priceEvidence, trade?.costEvidence, issue),
      broker: compare(broker, calculated, costProvenance, trade?.priceEvidence, trade?.costEvidence, issue),
    };
  });
}
