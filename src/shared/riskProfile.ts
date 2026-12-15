import { instrumentSpec } from './financialEngine';
import type { DdType } from './propRules';

export const accountKinds = ['evaluation', 'funded', 'personal', 'paper', 'backtest'] as const;
export const firmNames = ['Lucid', 'Apex Trader Funding', 'Topstep', 'FTMO', 'TradeDay',
  'MyFundedFutures', 'Earn2Trade', 'Other/Custom'] as const;
export const assetKinds = ['futures','stock','option','forex','crypto'] as const;
export type AccountKind = typeof accountKinds[number];
type Asset = typeof assetKinds[number];
export interface Spec {
  symbol?: string; exchange?: string; asset?: Asset; currency?: string;
  tick?: number; point?: number; lot?: number;
  open?: string; close?: string; zone?: string;
}
export interface Rules {
  kind?: AccountKind; firm?: string; startDate?: string; drawdown?: DdType;
  balance?: number; distance?: number; lock?: number; lockTrigger?:number; dailyLoss?: number; target?: number;
  consistency?: number; maxContracts?: number; minDays?: number; payout?: string;
  boundary?: number; zone?: string;
}
export interface Profile {rules: Rules; spec: Spec; confirmed: boolean}
export interface Review { day: string; setup: string; checks: string[]; note: string }
export const checkLabels = {
  terms:'I checked the account, attempt and limits.',
  size:'I checked the symbol, currency, size and stop.',
  costs:'I reviewed fees and the exit plan.',
  process:'I followed my plan and reviewed the result.'
};
export const validDate = (s: unknown): s is string => typeof s === 'string' &&
  /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10) === s;
export function validZone(s: unknown): s is string {
  if (typeof s !== 'string' || !s || s.length > 64) return false;
  try { new Intl.DateTimeFormat('en',{timeZone:s}); return true; } catch { return false; }
}
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, n=80) => typeof v === 'string' && !!v.trim() && v.length<=n && !/[\x00-\x1f]/.test(v);
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n>0 && n<1e9;
const amount = (n: unknown) => positive(n) && Math.round(n*100)/100===n;
const hhmm = (s:unknown) => typeof s==='string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
export function validProfile(v:unknown): v is Profile {
  if (!plain(v) || !plain(v.rules) || !plain(v.spec) || v.confirmed!==true ||
      Object.keys(v).some(k=>!['rules','spec','confirmed'].includes(k))) return false;
  for (const [k,x] of Object.entries(v.rules)) {
    const ok = k==='kind' ? accountKinds.some(t=>t===x) : k==='firm' ? text(x) :
      k==='startDate' ? validDate(x) : k==='drawdown' ? ['static','intraday','eod'].some(t=>t===x) :
      k==='zone' ? validZone(x) : k==='boundary' ? typeof x==='number' && Number.isInteger(x) && x>=0 && x<=23 :
      k==='payout' ? text(x,500) : k==='consistency' ? amount(x) && Number(x)<=100 :
      ['maxContracts','minDays'].includes(k) ? positive(x) && Number.isInteger(x) :
      ['balance','distance','lock','lockTrigger','dailyLoss','target'].includes(k) && amount(x);
    if (!ok) return false;
  }
  for (const [k,x] of Object.entries(v.spec)) {
    const ok = k==='asset' ? assetKinds.some(t=>t===x) : k==='zone' ? validZone(x) :
      k==='currency' ? typeof x==='string' && /^[A-Z]{3}$/.test(x) :
      k==='open'||k==='close' ? hhmm(x) : k==='lot' ? positive(x) && Number.isInteger(x) :
      ['tick','point'].includes(k) ? positive(x) && Math.round(x*1e6)/1e6===x :
      ['symbol','exchange'].includes(k) && text(x,32);
    if (!ok) return false;
  }
  const r=v.rules as Rules;
  const cents=(value:number)=>Math.round(value*100);
  if (r.lockTrigger && (r.drawdown!=='eod' || !r.lock || !r.distance ||
      cents(r.lockTrigger)!==cents(r.lock)+cents(r.distance))) return false;
  if (r.lock && r.distance && r.balance && cents(r.lock)<cents(r.balance)-cents(r.distance)) return false;
  return matchesContract(v.spec as Spec);
}
export function validReview(v: unknown): v is Review {
  return plain(v) && Object.keys(v).length===4 && validDate(v.day) && text(v.setup,100) &&
    typeof v.note==='string' && v.note.length<=1000 && !v.note.includes('\0') &&
    Array.isArray(v.checks) && v.checks.length<=4 && new Set(v.checks).size===v.checks.length &&
    v.checks.every(k=>typeof k==='string' && Object.prototype.hasOwnProperty.call(checkLabels,k));
}

// Only reviewed templates may prefill values. Unsourced firm names always open blank.
export function template(firm:string, source?:{url:string;checked:string;version:string;rules:Rules}) {
  const sourced = source && /^https:\/\/[^/\s]+\/.+/.test(source.url) && validDate(source.checked) && source.version.trim();
  return {confirmed:false, spec:{}, rules:{...(sourced ? source.rules : {}),firm}} satisfies Profile;
}
export function activeProfile(account:unknown, attempt:unknown) {
  const chosen = attempt ?? account;
  return validProfile(chosen) ? chosen : null;
}

// Legacy records remain intact. Display only explicit stored settings for confirmation.
export function legacyDraft(a:Record<string,unknown>):Profile {
  const rules:Rules={};
  const pairs = {balance:'prop_starting_balance',distance:'prop_max_drawdown',lock:'prop_lock_floor',lockTrigger:'prop_lock_trigger',
    dailyLoss:'prop_daily_loss_limit',target:'prop_profit_target',consistency:'prop_consistency_pct',
    minDays:'prop_min_trading_days',maxContracts:'max_contracts'} as const;
  for (const [k,field] of Object.entries(pairs)) {
    const n=Number(a[field]);
    if (positive(n)) rules[k as keyof typeof pairs]=n;
  }
  if (a.prop_lock_at_start===true && rules.balance && !rules.lock) rules.lock=rules.balance;
  if (rules.distance && ['static','intraday','eod'].includes(String(a.prop_dd_type))) rules.drawdown=a.prop_dd_type as DdType;
  if (validDate(a.start_date)) rules.startDate=a.start_date;
  if (accountKinds.some(k=>k===a.account_type)) rules.kind=a.account_type as AccountKind;
  if (validZone(a.timezone)) rules.zone=a.timezone;
  if (Number.isInteger(a.day_boundary_hour)) rules.boundary=Number(a.day_boundary_hour);
  if (a.prop_preset) rules.firm=String(a.prop_preset);
  return {rules,spec:{},confirmed:false};
}

const contracts = {
  NQ:'https://www.cmegroup.com/markets/equities/nasdaq/e-mini-nasdaq-100/specs',
  MNQ:'https://www.cmegroup.com/markets/equities/nasdaq/micro-e-mini-nasdaq-100/specs'
};
export function verifiedContract(symbol:string) {
  const s=instrumentSpec(symbol);
  if (!s) return null;
  const spec:Spec={symbol:s.root,asset:'futures',exchange:'CME',tick:s.tickSize,point:s.pointValue,
    currency:s.currency,open:'17:00',close:'16:00',zone:'America/Chicago'};
  return {spec,source:contracts[s.root],checked:'2026-12-15',version:s.version};
}
function matchesContract(s:Spec) {
  const known=instrumentSpec(s.symbol);
  if (!known || s.exchange?.trim().toUpperCase()!=='CME') return true;
  return (!s.asset || s.asset==='futures') && (!s.currency || s.currency===known.currency) &&
    (s.tick===undefined || s.tick===known.tickSize) && (s.point===undefined || s.point===known.pointValue);
}
export function sameContract(spec:Spec, symbol:string) {
  const normalized=(value:string)=>value.trim().toUpperCase();
  if (!spec.symbol) return false;
  const base=spec.exchange==='CME' && spec.asset==='futures' && instrumentSpec(spec.symbol);
  return base && spec.symbol===base.root ? instrumentSpec(symbol)?.root===base.root :
    normalized(spec.symbol)===normalized(symbol);
}
export function sessionAt(s:Spec, instant:string) {
  if (!validZone(s.zone) || !s.open || !s.close || !hhmm(s.open) || !hhmm(s.close) || s.open===s.close ||
      !/(Z|[+-]\d\d:\d\d)$/.test(instant) || !Number.isFinite(Date.parse(instant))) return null;
  const fmt=new Intl.DateTimeFormat('en-CA',{hourCycle:'h23',timeZone:s.zone,hour:'2-digit',minute:'2-digit',
    year:'numeric',month:'2-digit',day:'2-digit'});
  const p=Object.fromEntries(fmt.formatToParts(new Date(instant)).map(v=>[v.type,v.value]));
  const local=p.hour+':'+p.minute;
  const overnight=s.open>s.close;
  const inside=overnight ? local>=s.open || local<s.close : local>=s.open && local<s.close;
  const date=new Date(Date.UTC(+p.year,+p.month-1,+p.day+(overnight && local>=s.open ? 1:0)));
  return {day:date.toISOString().slice(0,10),inside:inside && date.getUTCDay()!==0 && date.getUTCDay()!==6};
}

export function coachStats(s:Spec, trades:{symbol:string;instant:string|null;quantity:number}[],max?:number) {
  let inside=0,outside=0,unknown=0,over=0;
  for (const trade of trades) {
    if (!sameContract(s,trade.symbol)) continue;
    if (max && Math.abs(trade.quantity)>max) over++;
    const clock=trade.instant && sessionAt(s,trade.instant);
    if (!clock) unknown++; else if(clock.inside) inside++; else outside++;
  }
  const total=inside+outside+unknown;
  return {inside,outside,unknown,total,over:max && total ? over : null};
}

// Quantity is in shares, contracts or lots. Costs are explicit per unit, in the account currency.
export interface SizeInputs {quantity:number; stop:number; target?:number; fee?:number; entrySlip?:number; exitSlip?:number}
const scale=1000000n;
function fixed(n:unknown) {
  if (typeof n!=='number' || n<0 || n>=1e9 || !Number.isFinite(n) || Math.round(n*1e6)/1e6!==n) return null;
  return BigInt(Math.round(n*1e6));
}
const money = (n:bigint) => {
  const cents=n*100n/(scale*scale);
  return cents*scale*scale===n*100n && Number.isSafeInteger(Number(cents)) ? Number(cents)/100 : null;
};
export function sizeEstimate(spec:Spec,currency:string|undefined,input:SizeInputs) {
  if (!matchesContract(spec) || !spec.symbol || !spec.exchange || !spec.asset || !['futures','stock','option'].includes(spec.asset) ||
      !currency || currency!==spec.currency || !positive(input.quantity) || !Number.isInteger(input.quantity)) return null;
  const units=BigInt(input.quantity);
  const point=fixed(spec.asset==='option' ? spec.lot : spec.point);
  const step=fixed(spec.tick), stop=fixed(input.stop);
  const target=fixed(input.target);
  if (!point || !step || !stop || stop%step || (spec.asset==='option' && !Number.isInteger(spec.lot)) ||
      (input.target!==undefined && (!target || target%step))) return null;
  const planned=money(units*point*stop);
  if (planned===null) return null;
  const result={planned, ticks:Number(stop/step), tickValue:money(point*step),
    modelled:null as number|null,reward:null as number|null,ratio:null as number|null};
  const fee=fixed(input.fee), entry=fixed(input.entrySlip), exit=fixed(input.exitSlip);
  if (fee===null || entry===null || exit===null || entry%step || exit%step) return result;
  const cost=units*(point*(entry+exit)+fee*scale);
  result.modelled=money(units*point*stop+cost);
  // A limit target models entry slippage only. Option mode is premium debit, without an exit projection.
  if (target && spec.asset!=='option') result.reward=money(units*(point*(target-entry)-fee*scale));
  if (result.modelled && result.reward!=null) result.ratio=result.reward/result.modelled;
  return result;
}
