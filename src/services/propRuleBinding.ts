import { checkedOn, drawdownVersions, type DrawdownVersion } from '../shared/propEquityPath';
import { isCalendarInstant } from '../shared/financialEngine';

/** A reviewed, attempt-specific attestation. Presets and client requests cannot issue one.
 * completeThrough covers executions AND cash movements from the opening balance.
 * Live-equity versions require independently attested account-wide marks.
 */
export interface VerifiedPropRule {
  version: string;
  source: string;
  currency: string;
  timezone: string;
  boundaryHour: number;
  startingBalance: number;
  maxDrawdown: number | null;
  dailyLossLimit: number | null;
  ddType: 'static' | 'intraday' | 'eod';
  equityEvidence?: unknown;
  basis: 'realized-close' | 'net-liquidation';
  equality: 'touch';
  from: string;
  through: string;
  completeThrough: string;
}

export interface PropRuleAssignment extends VerifiedPropRule {
  ownerId: number;
  accountId: number;
  attemptId: number;
  plan: string;
  sourceCheckedOn: string;
  approvedOn: string;
  noNonTradeCashMovements: true;
}

/** Only server-provisioned attestations can bind a rule. This source is empty by default.
 * Each attestation covers one whole attempt, including its starting cash and every cash movement.
 * Terms that changed within an attempt and ambiguous bindings are unsupported.
 */
export function selectPropRule(records: unknown, owner: number, account: number, attempt: number): PropRuleAssignment | null {
  if (!Array.isArray(records)) return null;
  const matches = records.filter(r => r?.ownerId === owner && r.accountId === account && r.attemptId === attempt);
  if (matches.length !== 1) return null;
  const r = matches[0];
  const date = (s: unknown) => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && isCalendarInstant(s);
  const amount = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0 &&
    Number.isSafeInteger(Math.round(v*100)) && Math.round(v*100)/100 === v;
  if (typeof r.version !== 'string' || !/^[a-zA-Z0-9._-]{1,48}$/.test(r.version) ||
      typeof r.plan !== 'string' || !r.plan.trim() || typeof r.source !== 'string' || !/^https:\/\//.test(r.source) ||
      !date(r.sourceCheckedOn) || !date(r.approvedOn) || r.sourceCheckedOn > r.approvedOn || r.noNonTradeCashMovements !== true ||
      !date(r.from) || !date(r.through) || r.from > r.through ||
      !isCalendarInstant(r.completeThrough) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(r.completeThrough) ||
      typeof r.timezone !== 'string' || !r.timezone || !Number.isInteger(r.boundaryHour) || r.boundaryHour < 0 || r.boundaryHour > 23 ||
      !['USD','CAD','INR'].includes(r.currency) || !amount(r.startingBalance) ||
      !(r.maxDrawdown === null || amount(r.maxDrawdown)) || !(r.dailyLossLimit === null || amount(r.dailyLossLimit)) ||
      r.equality !== 'touch') return null;
  if (!Object.prototype.hasOwnProperty.call(drawdownVersions, r.version)) return null;
  const spec = drawdownVersions[r.version as DrawdownVersion];
  if (r.source !== spec.source || r.plan !== spec.plan || r.sourceCheckedOn !== checkedOn ||
      r.from < checkedOn || r.ddType !== spec.model || r.basis !== 'net-liquidation' ||
      r.timezone !== spec.timezone || r.boundaryHour !== spec.boundaryHour || r.currency !== 'USD' ||
      r.startingBalance !== 50000 || r.maxDrawdown !== 2000 ||
      !(r.dailyLossLimit === null || (spec.model === 'eod' && r.dailyLossLimit === 1000))) return null;
  return r as PropRuleAssignment;
}

export function resolvePropRule(owner: number, account: number, attempt: number): VerifiedPropRule | null {
  const configured = process.env.PROP_RULE_ATTESTATIONS;
  if (!configured) return null;
  try {
    const assignment = selectPropRule(JSON.parse(configured),owner,account,attempt);
    return assignment && assignment.approvedOn <= new Date().toISOString().slice(0,10) ? assignment : null;
  }
  catch { return null; }
}
