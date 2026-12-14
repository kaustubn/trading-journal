import { instantMs } from '../shared/executionAttribution';
import { dailyReports } from '../shared/dailyReports';
import { Router, Request, Response } from 'express';
import { POINT_VALUE, pointValue } from '../utils/pointValue';
import { executionContract, instrumentSpec, malformedDeliverySymbol } from '../shared/financialEngine';
import { accountGross, estimatedGross, tradeEvidence, TradeFill, TradeSide, ReportedPnl } from '../shared/tradeEvidence';
import crypto from 'crypto';
import type { PoolClient } from 'pg';
import pool from '../db';
import { getCurrentAttemptId } from './attempts';

const router = Router();

// --- Minimal RFC-4180-ish CSV parser (handles quoted fields + commas) ---
function parseCSV(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(v => v.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); if (row.some(v => v.trim() !== '')) rows.push(row); }
  return rows;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

// Column synonyms → canonical field (exact-normalized match preferred, then contains)
const SYNONYMS: Record<string, string[]> = {
  symbol:      ['symbol', 'ticker', 'instrument', 'contract', 'tradingsymbol', 'product', 'name', 'scrip', 'stock'],
  side:        ['side', 'direction', 'action', 'buysell', 'bs', 'ordertype', 'position', 'transactiontype', 'tradetype'],
  quantity:    ['quantity', 'qty', 'buyqty', 'sellqty', 'size', 'contracts', 'shares', 'volume', 'lots', 'filledqty'],
  entry_price: ['entryprice', 'buyprice', 'avgentry', 'openprice', 'avgprice', 'entryavg', 'avgfillprice', 'fillprice', 'buyavgprice', 'entry'],
  exit_price:  ['exitprice', 'sellprice', 'avgexit', 'closeprice', 'sellavgprice', 'exitavg', 'exit'],
  entry_time:  ['entrytime', 'entrydate', 'opentime', 'opendate', 'datetime', 'date', 'boughttimestamp', 'tradedate', 'orderexecutiontime', 'filltime', 'executiontime', 'time', 'orderdatetime', 'tradetime', 'placingtime', 'closingtime'],
  exit_time:   ['exittime', 'exitdate', 'closetime', 'closedate', 'soldtimestamp'],
  pnl:         ['pnl', 'pl', 'grosspl', 'grosspnl', 'netpnl', 'realizedpnl', 'realized', 'profit', 'plvalue', 'profitloss', 'net'],
  setup:       ['setup', 'setuptag', 'strategy'],
  notes:       ['notes', 'note', 'comment', 'comments', 'remarks', 'segment'],
  // Only our own backtest exports carry this; broker files keep the field-hash dedupe
  trade_id:    ['backtesttradeid'],
  entry_contract: ['entrycontract', 'entrysymbol'],
  exit_contract: ['exitcontract', 'exitsymbol'],
  exchange_fee: ['exchangefee', 'exchangefees'],
  commission:  ['commission', 'commissions', 'fees', 'fee', 'totalfees', 'brokerage', 'charges', 'comm'],
};

function buildColumnMap(header: string[]): Record<string, number> {
  const map: Record<string, number> = {};
  const nheader = header.map(norm);
  // Pass 1: exact normalized matches (highest confidence)
  nheader.forEach((nh, i) => {
    for (const [field, syns] of Object.entries(SYNONYMS)) {
      if (map[field] === undefined && syns.includes(nh)) map[field] = i;
    }
  });
  // Pass 2: contains-matches for anything still unmapped
  nheader.forEach((nh, i) => {
    for (const [field, syns] of Object.entries(SYNONYMS)) {
      if (nh === 'pnlcurrency') continue;
      if (field === 'entry_contract' || field === 'exit_contract') continue;
      if (field === 'commission' && SYNONYMS.exchange_fee.includes(nh)) continue;
      if (map[field] === undefined && syns.some(s => s.length >= 3 && nh.includes(s))) map[field] = i;
    }
  });
  return map;
}

// Some brokers (e.g. Fyers Realised P&L) prepend metadata + a summary block
// before the real header. Find the first row that maps to a valid trade header.
function findHeaderRow(rows: string[][]): { idx: number; map: Record<string, number> } {
  for (let i = 0; i < Math.min(rows.length, 40); i++) {
    // Execution-log / order-book header (price column is "Traded price", no P&L col)
    if (detectExecutionLog(rows[i])) {
      return { idx: i, map: buildColumnMap(rows[i]) };
    }
    const map = buildColumnMap(rows[i]);
    const cols = Object.keys(map).length;
    if (map.symbol !== undefined && (map.entry_price !== undefined || map.pnl !== undefined) && cols >= 3) {
      return { idx: i, map };
    }
  }
  return { idx: 0, map: buildColumnMap(rows[0]) };
}

// Pull a fallback date from a "Date Range,From dd/mm/yyyy to dd/mm/yyyy" preamble line
function extractFallbackDate(rows: string[][]): Date | null {
  for (const row of rows.slice(0, 15)) {
    const joined = row.join(' ');
    const m = joined.match(/to\s+(\d{2})\/(\d{2})\/(\d{4})/i);
    const date = m ?? (/date/i.test(joined) && joined.match(/(\d{2})\/(\d{2})\/(\d{4})/));
    if (date) {
      const end = new Date(`${date[3]}-${date[2]}-${date[1]}T12:00:00`);
      if (end.getFullYear() === Number(date[3]) && end.getMonth() + 1 === Number(date[2]) &&
          end.getDate() === Number(date[1])) return end;
    }
  }
  return null;
}

// Parse "DD-MM-YYYY HH:MM:SS" (Fyers Order Book) — JS Date can't do DD-MM-YYYY natively
function parseDMY(v: string | undefined): Date | null {
  if (!v) return null;
  const m = String(v).match(/(\d{2})-(\d{2})-(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return parseDate(v);
  const dt = new Date(
    Number(m[3]), Number(m[2]) - 1, Number(m[1]),
    m[4] ? Number(m[4]) : 12, m[5] ? Number(m[5]) : 0, m[6] ? Number(m[6]) : 0
  );
  return isNaN(dt.getTime()) ? null : dt;
}

// Detect an execution-log / order-book style CSV (one row per fill, has status + side)
function detectExecutionLog(header: string[]): null | {
  iName: number; iSide: number; iStatus: number; iPrice: number; iDate: number; iQty: number;
} {
  const nh = header.map(norm);
  const find = (opts: string[]) => nh.findIndex(h => opts.includes(h));
  const iName = find(['name', 'symbol', 'tradingsymbol', 'instrument', 'contract']);
  const iSide = find(['side', 'buysell', 'transactiontype', 'bs']);
  const iStatus = find(['status', 'orderstatus']);
  // Tradovate uses "Avg Fill Price" / "avgPrice"
  const iPrice = find(['tradedprice', 'tradeprice', 'avgtradedprice', 'executedprice', 'fillprice', 'avgfillprice', 'avgprice']);
  // Tradovate uses "Update Time" (TV download) or "Fill Time" (desktop export)
  const iDate = find(['datetime', 'dateandtime', 'ordertime', 'tradetime', 'executiontime', 'placingtime', 'closingtime', 'updatetime', 'filltime', 'time']);
  const iQty = find(['qty', 'quantity', 'filledqty', 'tradedqty']);
  if ([iName, iSide, iStatus, iPrice, iDate, iQty].every(i => i >= 0)) {
    return { iName, iSide, iStatus, iPrice, iDate, iQty };
  }
  return null;
}


function headerContractColumns(header: string[]): number[] {
  return header.map((name, i) => [...SYNONYMS.entry_contract, ...SYNONYMS.exit_contract].includes(norm(name)) ? i : -1)
    .filter(i => i >= 0);
}

// Unknown instruments have no pricing spec. We can still detect contradictory
// delivery labels without assigning a multiplier or inferring a delivery month.
function conflictingContracts(symbol: string, fills: readonly {contract?: string}[]): boolean {
  const labels = fills.flatMap(f => f.contract ? [f.contract.trim().toUpperCase()] : []);
  if (malformedDeliverySymbol(symbol)) return true;
  if (!labels.length) return false;
  if (instrumentSpec(symbol)) return !executionContract(symbol, fills);
  const label = symbol.trim().toUpperCase().replace(/^[A-Z_]+:/, '');
  const delivery = /^([A-Z0-9]+)([FGHJKMNQUVXZ])(\d{1,2}|[1-9]\d{3})$/;
  const named = delivery.exec(label);
  if (new Set(labels).size > 1) return true;
  const declared = delivery.exec(labels[0].replace(/^[A-Z_]+:/, ''));
  if (!declared) return named !== null && label !== labels[0];
  if (!named) return label.replace(/1!$/, '') !== declared[1];
  return named[1] !== declared[1] || named[2] !== declared[2] ||
    !(named[3].endsWith(declared[3]) || declared[3].endsWith(named[3]));
}

// Reconstruct INDIVIDUAL round-trip trades from a fill log.
// Fills are grouped per symbol, sorted by time, then split into flat-to-flat
// segments — each time the net position returns to zero, that's one trade.
// This gives one trade per scalp instead of one lump per day.
// Only explicit commission and exchange-fee amounts in settlement currency establish costs.
// Generic "fees" may already include commission. Never add them on top or treat blanks as zero.
function settlementFee(cell:string|undefined,currency:string|null,symbol:string):number|undefined {
  const match=/^\+?(\d+)(?:\.(\d{1,2})0*)?$/.exec(cell?.trim()??'');
  if(!match || !currency || currency!==instrumentSpec(symbol)?.currency) return undefined;
  const cents=Number(match[1])*100 + Number((match[2]??'').padEnd(2,'0'));
  return Number.isSafeInteger(cents) ? cents : undefined;
}

function aggregateExecutions(rows: string[][], headerIdx: number, m: {
  iName: number; iSide: number; iStatus: number; iPrice: number; iDate: number; iQty: number;
}, priceBasis: 'execution' | 'reference') {
  const headers=rows[headerIdx].map(norm);
  const commissionIndex=headers.findIndex(h=>['commission','commissions','brokerage','comm'].includes(h));
  const exchangeIndex=headers.findIndex(h=>SYNONYMS.exchange_fee.includes(h));
  const currencyIndex=headers.flatMap((h,i)=>['currency','pnlcurrency','feecurrency','commissioncurrency'].includes(h)?[i]:[]);
  interface Fill { commission?:number; fee?:number; time: Date; instantUtc?: string; isSell: boolean; qty: number; price: number; contract?: string }
  const contractColumns = headerContractColumns(rows[headerIdx]);
  const contractErrors: string[] = [];
  const groups = new Map<string, {symbol: string; fills: Fill[]}>();
  let executed = 0, skippedNonExec = 0;

  for (let r = headerIdx + 1; r < rows.length; r++) {
    const row = rows[r];
    const status = (row[m.iStatus] || '').toLowerCase();
    // Fyers says "Executed", TradingView says "Filled" — accept both, skip cancelled/rejected/working
    if (!['executed','filled','fully filled','complete','completed'].includes(status.trim())) { skippedNonExec++; continue; }
    const qty = toNum(row[m.iQty]);
    const price = toNum(row[m.iPrice]);
    if (!qty || !price || qty <= 0 || price <= 0) { skippedNonExec++; continue; }
    const symbol = (row[m.iName] || '').trim();
    if (!symbol) continue;
    const stamp=row[m.iDate]?.trim();
    const observedTime=instantMs(stamp);
    const dt = observedTime !== null ? new Date(observedTime) : parseDMY(stamp);
    if (!dt) continue;
    const side = parseSide(row[m.iSide]);
    if (!side || !Number.isSafeInteger(qty)) { skippedNonExec++; continue; }
    const declared = contractColumns.map(i => (row[i] ?? '').trim()).filter(Boolean);
    const contract = declared.length ? executionContract(symbol, declared.map(contract => ({ contract }))) : null;
    if (conflictingContracts(symbol, declared.map(contract => ({contract})))) {
      contractErrors.push('Row ' + (r + 1) + ': incompatible execution contract evidence');
      continue;
    }
    executed++;
    const isSell = side === 'SHORT';
    const delivery = contract ?? declared[0]?.toUpperCase() ?? executionContract(symbol, []) ?? undefined;
    const key = JSON.stringify([symbol, delivery ?? null]);
    let group = groups.get(key);
    if (!group) { group = {symbol, fills: []}; groups.set(key, group); }
    const currencies=new Set(currencyIndex.map(i=>row[i]?.trim().toUpperCase()).filter(Boolean));
    if(currencies.size>1){contractErrors.push('Conflicting fill currencies on row '+(r+1));continue;}
    const unit=currencies.values().next().value??null;
    group.fills.push({commission:settlementFee(row[commissionIndex],unit,symbol),
      fee:settlementFee(row[exchangeIndex],unit,symbol), time: dt, ...(observedTime !== null ? {instantUtc:dt.toISOString()} : {}), isSell, qty, price, contract: delivery });
  }

  type RoundTrip = { symbol: string; entry_time: Date; exit_time: Date; entry_price: number; exit_price: number;
    quantity: number; evidence: ReturnType<typeof tradeEvidence>; legacyBuy: number; legacyPnl: number;
    legacyGroup?: string };
  const trades: RoundTrip[] = [];
  const openPositions: { symbol: string; qty: number }[] = [];
  for (const {symbol, fills} of groups.values()) {
    fills.sort((a, b) => a.time.getTime() - b.time.getTime());
    let pos = 0;
    let commission:number|undefined=0, fee:number|undefined=0;
    let entries: TradeFill[] = [], exits: TradeFill[] = [];
    let first = fills[0].time;
    // Older imports emitted one row only when the position returned to exactly flat.
    // A reversal that crossed zero could therefore be embedded in a larger historical row.
    let legacyStart = first, legacyTradeStart = trades.length;
    let buyQty = 0, buyTotal = 0, sellQty = 0, sellTotal = 0;
    for (const f of fills) {
      if (!buyQty && !sellQty) legacyStart = f.time;
      if (f.isSell) { sellQty += f.qty; sellTotal += f.qty * f.price; }
      else { buyQty += f.qty; buyTotal += f.qty * f.price; }
      commission=commission===undefined || f.commission===undefined ? undefined : commission+f.commission;
      fee=fee===undefined || f.fee===undefined ? undefined : fee+f.fee;
      let left = f.qty;
      const direction = f.isSell ? -1 : 1;
      if (pos && Math.sign(pos) !== direction) {
        const side: TradeSide = pos > 0 ? 'long' : 'short';
        const closing = Math.min(left, Math.abs(pos));
        exits.push({ price: f.price, quantity: closing, ...(f.instantUtc ? {instantUtc:f.instantUtc} : {}), contract: f.contract });
        left -= closing;
        pos += direction * closing;
        if (!pos) {
          const qty = entries.reduce((n, e) => n + e.quantity, 0);
          const average = (legs: TradeFill[]) => legs.reduce((v, e) => v + e.price * e.quantity, 0) / qty;
          const entry = average(entries), exit = average(exits);
          // A reversal spans two trades. Without per-leg charges neither trade has a confirmed net.
          if(left) commission=fee=undefined;
          const evidence = {...tradeEvidence(symbol, side, entries, exits, [], commission, fee, priceBasis), ...(f.instantUtc ? {closeInstantUtc:f.instantUtc} : {})};
          if (conflictingContracts(symbol, [...entries, ...exits]))
            contractErrors.push('Incompatible delivery contracts within a round trip');
          // Preserve the previous import identifier for rows already ingested, including short round trips.
          const legacyBuy = side === 'long' ? entry : exit, legacySell = side === 'long' ? exit : entry;
          trades.push({ symbol, entry_time: first, exit_time: f.time, entry_price: entry, exit_price: exit,
            quantity: qty, evidence, legacyBuy, legacyPnl: (legacySell - legacyBuy) * qty * legacyIdMultiplier(symbol) });
          entries = []; exits = [];
          if(!left) commission=fee=0;
        }
      }
      if (left) {
        if (!pos) first = f.time;
        entries.push({ price: f.price, quantity: left, ...(f.instantUtc ? {instantUtc:f.instantUtc} : {}), contract: f.contract });
        pos += direction * left;
      }
      if (buyQty === sellQty) {
        const avgBuy = buyTotal / buyQty, avgSell = sellTotal / sellQty;
        const oldPnl = (avgSell - avgBuy) * buyQty * legacyIdMultiplier(symbol);
        const group = [symbol, legacyStart.toISOString(), f.time.toISOString(), avgBuy, buyQty, oldPnl].join('|');
        for (let k = legacyTradeStart; k < trades.length; k++) trades[k].legacyGroup = group;
        legacyTradeStart = trades.length;
        buyQty = sellQty = buyTotal = sellTotal = 0;
      }
    }
    if (pos !== 0) openPositions.push({ symbol, qty: pos }); // not flat at the end of the file: not imported
  }
  const residualDirection = new Map<string, number>();
  for (const open of openPositions) {
    const direction = Math.sign(open.qty);
    if (residualDirection.has(open.symbol) && residualDirection.get(open.symbol) !== direction)
      contractErrors.push('Opposing unmatched fills declare different contracts');
    residualDirection.set(open.symbol, direction);
  }
  // Chronological order so the calendar/list read naturally
  trades.sort((a, b) => a.entry_time.getTime() - b.entry_time.getTime());
  return { trades, executed, skippedNonExec, openPositions, contractErrors };
}

function toNum(v: string | undefined): number | null {
  if (v === undefined || v === null) return null;
  const cleaned = String(v).replace(/[$₹,\s]/g, '');
  if (cleaned === '') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseSide(v: string | undefined): 'LONG' | 'SHORT' | null {
  if (!v) return null;
  const s = v.trim().toLowerCase();
  if (['buy','long','b'].includes(s)) return 'LONG';
  if (['sell','short','s'].includes(s)) return 'SHORT';
  return null;
}

function parseDate(v: string | undefined): Date | null {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
}

// Frozen identity rule for pre-engine imports. Never use this fallback to calculate an amount.
function legacyIdMultiplier(symbol: string): number {
  const s = symbol.replace(/^[A-Z_]+:/, '').toUpperCase().replace(/[^A-Z].*$/, '');
  if (Object.prototype.hasOwnProperty.call(POINT_VALUE, s)) return POINT_VALUE[s];
  const root = 'FGHJKMNQUVXZ'.includes(s.slice(-1)) ? s.slice(0, -1) : s;
  return Object.prototype.hasOwnProperty.call(POINT_VALUE, root) ? POINT_VALUE[root] : 1;
}

interface Planned {
  brokerTradeId: string; symbol: string; entry_time: Date; exit_time: Date | null;
  entry_price: number | null; exit_price: number | null; quantity: number; pnl: number | null;
  setup: string; notes: string | null; commission: number | null; dateMissing: boolean; sourceUndated?: boolean; priorLegIds?: string[]; alternateDatedIds?: string[]; previousVersionId?: string; identityDelivery?: string | null; previousId?: string; legacyGroupId?: string; evidence: ReturnType<typeof tradeEvidence>;
}

// The prior ID preserves the established account, timestamp and broker-field matching rules.
function importId(prefix: string, previousId: string, delivery: string | null, basis: string): string {
  return prefix + '_v2_' + crypto.createHash('sha256')
    .update(JSON.stringify([previousId, delivery, basis])).digest('hex');
}

// Count equal executions within a source, independent of unrelated rows or ordering.
function datedImportId(previousVersionId: string, side: TradeSide | null, exitPrice: number | null,
    exitTime: Date | null, occurrences: Map<string, number>): string {
  const facts = JSON.stringify([previousVersionId, side, exitPrice, exitTime?.toISOString() ?? null]);
  const ordinal = (occurrences.get(facts) ?? 0) + 1;
  occurrences.set(facts, ordinal);
  const prefix = previousVersionId.split('_', 1)[0];
  return prefix + '_d3_' + crypto.createHash('sha256').update(JSON.stringify([facts, ordinal])).digest('hex');
}

type CsvSide = 'LONG' | 'SHORT' | null;
type Leg = 'entry' | 'exit' | 'buy' | 'sell';
type LegColumn = {index: number; leg: Leg; kind: 'price' | 'time'};

function executionColumns(header: string[], col: Record<string, number>) {
  const sides: number[] = [], orderTypes: number[] = [], legs: LegColumn[] = [], unclearPrices: number[] = [];
  header.forEach((name, index) => {
    const key = norm(name);
    if (key === 'ordertype') orderTypes.push(index);
    else if (SYNONYMS.side.includes(key)) sides.push(index);
    const actionPrice = /^(?:avg|average)?(buy|sell)(?:avg|average)?price$/.exec(key);
    if (actionPrice) legs.push({index, leg: actionPrice[1] === 'buy' ? 'buy' : 'sell', kind:'price'});
    else if (['avgprice','avgfillprice','fillprice'].includes(key)) unclearPrices.push(index);
    else if (SYNONYMS.entry_price.includes(key)) legs.push({index, leg:'entry', kind:'price'});
    else if (SYNONYMS.exit_price.includes(key)) legs.push({index, leg:'exit', kind:'price'});
    else if ((index === col.entry_price || index === col.exit_price) && key.includes('price'))
      unclearPrices.push(index);
    if (key === 'boughttimestamp' || key === 'soldtimestamp')
      legs.push({index, leg:key === 'boughttimestamp' ? 'buy' : 'sell', kind:'time'});
    else if (SYNONYMS.entry_time.includes(key) || (index === col.entry_time && !SYNONYMS.exit_time.includes(key))) legs.push({index, leg:'entry', kind:'time'});
    else if (SYNONYMS.exit_time.includes(key) || index === col.exit_time) legs.push({index, leg:'exit', kind:'time'});
  });
  if (!sides.length && col.side !== undefined) sides.push(col.side);
  return {sides, orderTypes, legs, unclearPrices};
}

function readExecutions(row: string[], columns: ReturnType<typeof executionColumns>) {
  let side: CsvSide = null;
  for (const i of columns.sides) {
    if (!row[i]?.trim()) continue;
    const value = parseSide(row[i]);
    if (!value || (side && side !== value)) return {error:'Invalid or conflicting trade direction'} as const;
    side = value;
  }
  // Some exports put market/limit in Order Type; only directional values are side evidence.
  for (const i of columns.orderTypes) {
    const value = parseSide(row[i]);
    if (value && side && value !== side) return {error:'Conflicting trade direction'} as const;
    side ??= value;
  }
  if (columns.unclearPrices.some(i => row[i]?.trim())) return {error:'Price column does not identify a trade leg'} as const;
  const price = {entry: null, exit: null} as Record<'entry' | 'exit', number | null>;
  let explicitOpen: string|null=null, explicitClose: string | null = null;
  const time = {entry: null, exit: null} as Record<'entry' | 'exit', number | null>;
  for (const {index, leg, kind} of columns.legs) {
    const cell = row[index]?.trim();
    if (!cell) continue;
    if (!side && (kind === 'price' || leg === 'buy' || leg === 'sell'))
      return {error:'An explicit direction is required to assign execution evidence'} as const;
    const openingAction = side === 'SHORT' ? 'sell' : 'buy';
    const position = leg === 'entry' || leg === 'exit' ? leg : leg === openingAction ? 'entry' : 'exit';
    const values = kind === 'price' ? price : time;
    // Accept plain decimals and conventional grouped numbers, never concatenate malformed groups.
    if (kind === 'price' && !/^[$₹]?\s*\+?(?:(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(cell))
      return {error:'Invalid execution price'} as const;
    const value = kind === 'price' ? toNum(cell) : parseDate(cell)?.getTime() ?? null;
    if (kind === 'price' && (value === null || value <= 0)) return {error:'Invalid execution price'} as const;
    if (value === null) continue; // Preserve undated-source handling when a date is unreadable.
    if (values[position] !== null && values[position] !== value)
      return {error:'Conflicting ' + position + ' ' + kind + ' declarations'} as const;
    if (kind==='time' && instantMs(cell)!==null) {
      if (position==='entry') explicitOpen=new Date(value).toISOString();
      else explicitClose=new Date(value).toISOString();
    }
    values[position] = value;
  }
  if (price.entry !== null && price.exit === null && time.exit !== null)
    return {error:'A closing timestamp was supplied without a closing price'} as const;
  if (price.exit !== null && price.entry === null) return {error:'Exit price has no supporting entry price'} as const;
  return {side, explicitOpen, explicitClose, entryPrice:price.entry, exitPrice:price.exit,
    parsedEntry:time.entry === null ? null : new Date(time.entry),
    exitTime:time.exit === null ? null : new Date(time.exit)} as const;
}

function importValuation(rows: Planned[], currency: string | null) {
  // One file/account, no FX conversion inferred from a file or placeholder date.
  const inputs = rows.map(({ evidence: e }) => ({
    account_id: 0, trade_date: '', currency, settlement_currency: e.currency,
    delivery_contract: e.contract, price_basis: e.priceBasis, broker: e.broker,
    gross_cents: e.grossCents, net_cents: e.netCents,
  }));
  const [report] = dailyReports(inputs, []);
  return { currency, gross_pnl: report?.gross_pnl ?? (rows.length ? null : 0),
    net_pnl: report?.net_pnl ?? (rows.length ? null : 0), gross_missing: report?.gross_missing ?? 0,
    net_missing: report?.net_missing ?? 0, observed: report?.trade_count ?? 0,
    modeled: rows.length - (report?.trade_count ?? 0) };
}

// An account lock serializes this check with every CSV writer. Bytes and row ordinal
// prove an exact undated retry; matching economics alone cannot prove another fill.
async function hasUndatedOverlap(client: PoolClient, accountId: number, fresh: Planned[], exactIds: string[]) {
  const candidates = fresh.filter(p => p.sourceUndated || p.previousVersionId).map(p => ({
    root: instrumentSpec(p.symbol)?.root ?? p.symbol.trim().toUpperCase().replace(/^[A-Z_]+:/, ''),
    delivery: p.identityDelivery ?? p.evidence.contract ?? null, basis: p.evidence.priceBasis, undated: !!p.sourceUndated,
    qty: p.quantity, price: p.entry_price ?? 0
  }));
  if (!candidates.length) return false;
  const overlap = await client.query(
    `WITH history AS (
       SELECT quantity, entry_price, financial_evidence->>'priceBasis' AS basis,
              COALESCE(financial_evidence->>'contract', financial_evidence->>'identityDelivery') AS delivery,
              regexp_replace(regexp_replace(upper(trim(symbol)), '^[A-Z_]+:', ''),
                '^(MNQ|NQ)(1!|[HMUZ]([0-9]{1,2}|[0-9]{4}))$', '\\1') AS root,
              (left(broker_trade_id,7) = 'csv_u1_' OR financial_evidence->>'entryDateBasis' IN ('import-time','report-end')) AS undated
       -- Execution-log imports (ob_) are history too (Mission 003 finding 3: an undated CSV after an execution log).
       FROM trades WHERE account_id = $1 AND broker_trade_id ~ '^(csv_|bt_|ob_)'
         AND NOT (broker_trade_id = ANY($3::text[]))
     )
     SELECT 1 FROM jsonb_to_recordset($2::jsonb)
       AS p(root text, delivery text, basis text, undated boolean, qty int, price numeric)
     JOIN history h ON (h.root = p.root OR h.delivery = p.delivery OR h.delivery = p.root OR h.root = p.delivery)
       AND (h.basis IS NULL OR h.basis = p.basis)
       AND (h.delivery IS NULL OR p.delivery IS NULL OR h.delivery = p.delivery)
       AND (h.undated OR p.undated)
       AND ((h.undated AND p.undated) OR (h.quantity = p.qty AND h.entry_price = round(p.price, 2)))
     LIMIT 1`, [accountId, JSON.stringify(candidates), exactIds]);
  return overlap.rows.length > 0;
}

// Run after locking the owned account. Preview and import use the same decision.
async function matchImport(client: PoolClient, accountId: number, planned: Planned[]): Promise<{fresh: Planned[]} | {error: string}> {
  const ids = [...new Set(planned.flatMap(row =>
    [row.brokerTradeId, row.previousId, row.previousVersionId, ...(row.priorLegIds ?? []), ...(row.alternateDatedIds ?? [])].filter((id): id is string => !!id)))];
  const matches = ids.length ? await client.query(
    'SELECT broker_trade_id, financial_evidence, exit_time FROM trades WHERE account_id = $1 AND broker_trade_id = ANY($2)',
    [accountId, ids]) : { rows: [] };
  const existing = new Map(matches.rows.map(row => [row.broker_trade_id, row]));
  const seen = new Set<string>();
  const claimedLegacy = new Set<string>();
  // Re-import cannot add new split trades on top of an already-recorded legacy aggregate.
  const legacyGroups = [...new Set(planned.flatMap(p => p.legacyGroupId && p.legacyGroupId !== p.brokerTradeId ? [p.legacyGroupId] : []))];
  const historicalGroups = new Set<string>();
  if (legacyGroups.length) {
    const matches = await client.query(
      'SELECT broker_trade_id FROM trades WHERE account_id = $1 AND financial_evidence IS NULL AND broker_trade_id = ANY($2)',
      [accountId, legacyGroups]);
    for (const row of matches.rows) historicalGroups.add(row.broker_trade_id);
    if (planned.some(p => historicalGroups.has(p.legacyGroupId ?? '') &&
        (p.evidence.contract || p.evidence.priceBasis === 'reference')))
      return {error: 'Historical aggregate has no delivery or origin evidence. Review the original report.'};
  }
  const fresh: Planned[] = [];
  for (const p of planned) {
    // A previously reversed broker row may have a different key or a stable source ID.
    // Withhold the file before any inserts; historical valuations require separate review.
    if (p.priorLegIds?.some(id => existing.has(id) && existing.get(id).financial_evidence?.csvLegOrder !== 'entry-exit-v1'))
      return {error: 'An earlier import may have used different opening and closing legs. Review the original record.'};
    const alternateMatches = (p.alternateDatedIds ?? []).filter(id => existing.has(id));
    if (alternateMatches.length + Number(existing.has(p.brokerTradeId)) > 1)
      return {error: 'Multiple historical records match this execution. Review the original statement.'};
    if (alternateMatches.length === 1) continue;
    if (existing.has(p.brokerTradeId) || seen.has(p.brokerTradeId) || historicalGroups.has(p.legacyGroupId ?? '')) continue;
    seen.add(p.brokerTradeId);
    let duplicate = false;
    for (const id of [p.previousVersionId, p.previousId]) {
      const row = id && existing.get(id);
      if (!row || !id) continue;
      const old = row.financial_evidence;
      if (!old || !['reference','execution'].includes(old.priceBasis))
        return {error: 'Historical CSV identity is ambiguous. Review the original report.'};
      if (old.priceBasis !== p.evidence.priceBasis) continue;
      const delivery = p.identityDelivery ?? p.evidence.contract ?? p.evidence.entries[0]?.contract ?? null;
      const priorDelivery = old.contract ?? old.identityDelivery ?? old.entries?.[0]?.contract ?? old.exits?.[0]?.contract ?? null;
      if (delivery !== priorDelivery) {
        if (!delivery || !priorDelivery) return {error: 'Incomplete historical delivery evidence.'};
        continue;
      }
      if (p.sourceUndated) return {error: 'Historical source occurrence is ambiguous. Review the original report.'};
      if (p.previousVersionId) {
        // The former dated keys did not distinguish direction, exit price or exit time.
        if (!['long', 'short'].includes(old.side) || !p.evidence.side) return {error: 'Historical CSV direction is ambiguous.'};
        if (old.side !== p.evidence.side) continue;
        if (!Array.isArray(old.exits) || (!!row.exit_time !== !!p.exit_time))
          return {error: 'Historical CSV exit evidence is incomplete.'};
        const sameExits = old.exits.length === p.evidence.exits.length &&
          p.evidence.exits.every((fill, i) => old.exits[i]?.price === fill.price && old.exits[i]?.quantity === fill.quantity);
        if (!sameExits || (p.exit_time && new Date(row.exit_time).getTime() !== p.exit_time.getTime()))
          return {error: 'Historical CSV exits differ. Review the original report.'};
        if (claimedLegacy.has(id)) return {error: 'Historical CSV occurrence count is ambiguous.'};
        claimedLegacy.add(id);
      }
      duplicate = true;
    }
    if (!duplicate) fresh.push(p);
  }
  if (await hasUndatedOverlap(client, accountId, fresh, planned.map(p => p.brokerTradeId)))
    return {error: 'CSV rows overlap an import without reliable trade dates. Review the original broker report before importing.'};
  return {fresh};
}

// POST /api/import/csv  { account_id, csv, preview? }
// preview: true -> nothing is written; returns what WOULD be imported plus checks (duplicates, open positions,
// unknown contracts, commissions in the file vs the account's estimate, missing dates).
router.post('/import/csv', async (req: Request, res: Response) => {
  try {
    const user_id = req.userId;
    const { account_id: requestedAccount, csv } = req.body;
    const preview = req.body?.preview === true;

    if (!Number.isSafeInteger(Number(requestedAccount)) || Number(requestedAccount)<1 || typeof csv !== 'string' || !csv) {
      return res.status(400).json({ error: 'account_id and csv are required' });
    }

    // Verify ownership
    const own = await pool.query('SELECT id, currency, cost_per_trade, micro_cost_per_trade, timezone FROM accounts WHERE id = $1 AND user_id = $2', [requestedAccount, user_id]);
    if (own.rows.length === 0) return res.status(403).json({ error: 'Account not found' });

    const account_id: number = own.rows[0].id;
    const csvText = String(csv);
    const sourceDigest = crypto.createHash('sha256').update(csvText).digest('hex');
    const rows = parseCSV(csvText);
    if (rows.length < 2) return res.status(400).json({ error: 'CSV has no data rows' });

    // Locate the real header (skips broker preamble/summary blocks)
    const { idx: headerIdx, map: col } = findHeaderRow(rows);
    const header = rows[headerIdx];
    const isBacktest = col.trade_id !== undefined;
    const priceBasis = isBacktest ? 'reference' : 'execution';

    // Multiple competing symbol columns make the original fill grouping and dedupe key ambiguous.
    const identifiers = header.map((name, i) => SYNONYMS.symbol.includes(norm(name)) ? i : -1).filter(i => i >= 0);
    if (identifiers.length > 1 && rows.slice(headerIdx + 1).some(row => {
      const values = identifiers.map(i => (row[i] ?? '').trim().toUpperCase());
      return new Set(values.filter(Boolean)).size > 1;
    })) return res.status(400).json({ error: 'Ambiguous instrument columns. Supply one delivery-contract symbol per fill.' });

    for (const group of [['commission','commissions','brokerage','comm'],SYNONYMS.exchange_fee]) {
      if (header.filter(h=>group.includes(norm(h))).length>1)
        return res.status(400).json({error:'Ambiguous fee columns. Include each charge once.'});
    }
    const grossColumns = header.flatMap((name, i) => ['grosspl','grosspnl'].includes(norm(name)) ? [i] : []);
    if (grossColumns.length > 1) {
      for (let r = headerIdx + 1; r < rows.length; r++) {
        const amounts = grossColumns.filter(i => rows[r][i]?.trim()).map(i => toNum(rows[r][i]));
        if (amounts.includes(null) || new Set(amounts).size > 1)
          return res.status(400).json({ error: 'Row ' + (r + 1) + ': conflicting gross P&L declarations' });
      }
    }
    const planned: Planned[] = [];
    const datedOccurrences = new Map<string, number>();
    let mode = 'rows';
    let extra: Record<string, unknown> = {};
    const errors: string[] = [];
    let skippedRows = 0;

    // Order-book / execution-log format? Pair fills into round-trip trades.
    // (Checked BEFORE the generic column validation — order books have no P&L/entry column.)
    const execCols = detectExecutionLog(header);
    if (execCols) {
      mode = 'orderbook-aggregated';
      const { trades, executed, skippedNonExec, openPositions, contractErrors } = aggregateExecutions(rows, headerIdx, execCols, priceBasis);
      if (contractErrors.length) return res.status(400).json({ error: 'Conflicting execution contract evidence', errors: contractErrors.slice(0, 10) });
      extra = { executedFills: executed, ignoredRows: skippedNonExec, openPositions };
      for (const t of trades) {
        const hash = crypto.createHash('md5')
          .update(`${account_id}|${t.symbol}|${t.entry_time.toISOString()}|${t.exit_time?.toISOString?.() || ''}|${t.legacyBuy}|${t.quantity}|${t.legacyPnl}`)
          .digest('hex').slice(0, 20);
        const legacyGroupId = t.legacyGroup
          ? 'ob_' + crypto.createHash('md5').update(account_id + '|' + t.legacyGroup).digest('hex').slice(0, 20)
          : undefined;
        const previousId = 'ob_' + hash;
        const delivery = t.evidence.contract ?? t.evidence.entries[0]?.contract ?? null;
        const previousVersionId = importId(isBacktest ? 'bt' : 'ob', previousId, delivery, priceBasis);
        const brokerTradeId = datedImportId(previousVersionId, t.evidence.side, t.exit_price, t.exit_time, datedOccurrences);
        planned.push({ brokerTradeId, previousVersionId, previousId, legacyGroupId, symbol: t.symbol, entry_time: t.entry_time, exit_time: t.exit_time, entry_price: t.entry_price,
          exit_price: t.exit_price, quantity: t.quantity, pnl: accountGross(t.evidence, own.rows[0].currency), evidence: t.evidence, setup: 'Imported', notes: null, commission: null, dateMissing: false });
      }
    } else {
      // Generic (row-per-trade) formats: require a symbol + entry/buy price or P&L
      if (col.symbol === undefined || (col.entry_price === undefined && col.pnl === undefined)) {
        return res.status(400).json({
          error: 'Could not detect required columns. Need at least a symbol column and either an entry/buy price or a P&L column.',
          detected: Object.keys(col),
          headers: header,
        });
      }
      // No per-trade date column? Fall back to the report period-end date.
      const fallbackDate = col.entry_time === undefined ? extractFallbackDate(rows.slice(0, headerIdx)) : null;
      const contractColumns = headerContractColumns(header);
      const columns = executionColumns(header, col);
      const alternateOccurrences = new Map<string, number>();
      const priorOccurrences = new Map<string, number>();
      const currencyColumns = header.flatMap((h, i) => ['currency','pnlcurrency','feecurrency','commissioncurrency'].includes(norm(h)) ? [i] : []);
      for (let r = headerIdx + 1; r < rows.length; r++) {
        const row = rows[r];
        try {
          const symbol = (row[col.symbol] || '').trim();
          if (!symbol) { skippedRows++; continue; }
          const legs = readExecutions(row, columns);
          if ('error' in legs) return res.status(400).json({error: 'Row ' + (r + 1) + ': ' + legs.error});
          const {side, entryPrice, exitPrice, parsedEntry, exitTime} = legs;
          // Mission 003 finding: an exit before its entry must never enter reporting. Reject the whole file.
          if (parsedEntry && exitTime && exitTime.getTime() < parsedEntry.getTime())
            return res.status(400).json({error: 'Row ' + (r + 1) + ': exit time is before entry time'});
          const qty = toNum(row[col.quantity]);
          if (qty === null || !Number.isSafeInteger(qty) || qty < 1) { errors.push(`Row ${r + 1}: valid quantity required`); continue; }
          const filePnl = col.pnl !== undefined ? toNum(row[col.pnl]) : null;
          const dateMissing = !parsedEntry && !fallbackDate;
          const entryTime = parsedEntry || fallbackDate || new Date();
          const setup = col.setup !== undefined ? (row[col.setup] || '').trim() : 'CSV Import';
          const notes = col.notes !== undefined ? (row[col.notes] || '').trim() : null;
          const commission = col.commission !== undefined ? toNum(row[col.commission]) : null;
          const reported: ReportedPnl[] = [];
          const currencies = new Set(currencyColumns.map(i => (row[i] ?? '').trim().toUpperCase()).filter(Boolean));
          if (currencies.size > 1) return res.status(400).json({ error: 'Row ' + (r + 1) + ': conflicting currency declarations' });
          const reportedCurrency = currencies.values().next().value ?? null;
          const contracts = contractColumns.map(i => (row[i] ?? '').trim().toUpperCase()).filter(Boolean);
          if (conflictingContracts(symbol, contracts.map(contract => ({contract})))) {
            return res.status(400).json({ error: 'Row ' + (r + 1) + ': conflicting delivery-contract evidence' });
          }
          header.forEach((h, i) => {
            const key = norm(h);
            if (!SYNONYMS.pnl.includes(key) && i !== col.pnl) return;
            const value = toNum(row[i]);
            if (value !== null) reported.push({ value, currency: reportedCurrency,
              basis: key.includes('net') ? 'net' : key.includes('gross') ? 'gross' : 'unspecified',
              provenance: isBacktest ? 'modeled' : 'observed',
              evidence: { source: 'csv', reference: 'sha256:' + sourceDigest + ':row:' + (r + 1) + ':column:' + (i + 1) } });
          });
          const commissionOnly = ['commission','commissions','brokerage','comm'].includes(norm(header[col.commission] ?? ''));

          const evidence = { ...tradeEvidence(symbol, side === 'LONG' ? 'long' : side === 'SHORT' ? 'short' : null,
            entryPrice === null ? [] : [{ price: entryPrice, quantity: qty, instantUtc:legs.explicitOpen ?? undefined, contract: col.entry_contract === undefined ? undefined : row[col.entry_contract] ?? '' }],
            exitPrice === null ? [] : [{ price: exitPrice, quantity: qty, instantUtc:legs.explicitClose ?? undefined, contract: col.exit_contract === undefined ? undefined : row[col.exit_contract] ?? '' }], reported, settlementFee(commissionOnly ? row[col.commission] : undefined,reportedCurrency,symbol), settlementFee(row[col.exchange_fee],reportedCurrency,symbol), priceBasis), source: isBacktest ? 'backtest' : 'csv',
            ...(legs.explicitClose ? {closeInstantUtc:legs.explicitClose} : {}), csvLegOrder: 'entry-exit-v1', identityDelivery: contracts[0] ?? null, entryDateBasis: parsedEntry ? 'trade' : fallbackDate ? 'report-end' : 'import-time' };
          const tradeId = col.trade_id !== undefined ? (row[col.trade_id] || '').trim() : '';
          const delivery = evidence.contract ?? contracts[0] ?? null;
          // Preserve the preceding IDs exactly for read-only lookup, including repeated occurrences.
          const idsFor = (direction: CsvSide, entry: number | null, exit: number | null,
            opened: Date | null, closed: Date | null, occurrences: Map<string, number>, amount = filePnl) => {
            const legacyPnl = amount ?? (entry !== null && exit !== null
              ? (exit - entry) * qty * (direction === 'SHORT' ? -1 : 1) * legacyIdMultiplier(symbol) : null);
            const when = (opened ?? fallbackDate)?.toISOString() ?? `nodate:${row.join('|')}`;
            const shortHash = crypto.createHash('md5')
              .update(tradeId ? `${account_id}|${tradeId}` : `${account_id}|${symbol}|${when}|${entry}|${qty}|${legacyPnl}`)
              .digest('hex').slice(0, 20);
            const previousId = (tradeId ? 'bt_' : 'csv_') + shortHash;
            const v2 = importId(isBacktest ? 'bt' : 'csv', previousId, delivery, priceBasis);
            let brokerTradeId = v2;
            if (!tradeId) {
              if (opened) {
                const position = direction === 'LONG' ? 'long' : direction === 'SHORT' ? 'short' : null;
                brokerTradeId = datedImportId(v2, position, exit, closed, occurrences);
              } else {
                brokerTradeId = 'csv_u1_' + crypto.createHash('sha256')
                  .update(JSON.stringify([account_id, sourceDigest, r + 1])).digest('hex');
              }
            }
            return {brokerTradeId, previousVersionId: !tradeId && (opened || fallbackDate) ? v2 : undefined,
              previousId: !opened && !fallbackDate && col.entry_time === undefined && !tradeId ? undefined : previousId};
          };
          // Column order has no financial meaning. Keep the older per-column dated IDs for lookup.
          const amounts = [...new Set(reported.map(report => report.value))].sort((a,b) => a-b);
          const canonical = parsedEntry && !tradeId && amounts.length ? amounts[0] : filePnl;
          const ids = idsFor(side, entryPrice, exitPrice, parsedEntry, exitTime, datedOccurrences, canonical);
          const alternateDatedIds = parsedEntry && !tradeId ? amounts.filter(n => n !== canonical).map(n =>
            idsFor(side, entryPrice, exitPrice, parsedEntry, exitTime, alternateOccurrences, n).brokerTradeId) : [];
          const priorSide = parseSide(row[col.side]);
          const priorEntry = toNum(row[col.entry_price]), priorExit = toNum(row[col.exit_price]);
          const priorOpened = parseDate(row[col.entry_time]), priorClosed = parseDate(row[col.exit_time]);
          const prior = idsFor(priorSide, priorEntry, priorExit, priorOpened, priorClosed, priorOccurrences);
          const changed = side !== priorSide || entryPrice !== priorEntry || exitPrice !== priorExit ||
            parsedEntry?.getTime() !== priorOpened?.getTime() || exitTime?.getTime() !== priorClosed?.getTime();
          const priorLegIds = changed ? Object.values(prior).filter((id): id is string => !!id) : undefined;
          planned.push({ ...ids, priorLegIds, alternateDatedIds, sourceUndated: !tradeId && !parsedEntry, identityDelivery: delivery,
            symbol, entry_time: entryTime, exit_time: exitTime, entry_price: entryPrice, exit_price: exitPrice,
            quantity: qty, pnl: null, evidence, setup: setup || 'CSV Import', notes, commission, dateMissing });
        } catch (e: any) {
          errors.push(`Row ${r + 1}: ${e.message}`);
        }
      }
    }

    const currency = own.rows[0].currency;
    // Existing scalar consumers receive gross only. Preserve reported net separately.
    for (const trade of planned) {
      // trades.pnl carries only a supported (verified) gross; anything else stays NULL there.
      trade.pnl = importValuation([trade], currency).gross_pnl;
      if (trade.pnl !== null) continue;
      // Unsupported: keep the file's own single P&L figure (account currency), else a price estimate,
      // ONLY as labelled evidence (financial_evidence.pnlEstimate). It is shown as "unverified" and never
      // enters confirmed totals, risk or loss limits. Modeled (reference) rows keep no estimate.
      if (trade.evidence.priceBasis === 'reference') continue;
      const inCurrency = trade.evidence.broker.filter(b => b.currency === null || b.currency === currency);
      const unique = (list: typeof inCurrency) => [...new Set(list.map(b => b.value))];
      const all = unique(inCurrency), gross = unique(inCurrency.filter(b => b.basis !== 'net'));
      const fromFile = all.length === 1 ? all[0] : gross.length === 1 ? gross[0] : null;
      const estimate = fromFile ?? estimatedGross(trade.evidence, trade.symbol, currency, pointValue(trade.symbol));
      if (estimate === null) continue;
      trade.evidence = { ...trade.evidence, pnlEstimate: { value: estimate, provenance: 'estimated', currency,
        method: fromFile !== null ? 'file P&L column' : 'price-diff x qty x multiplier' } } as unknown as typeof trade.evidence;
    }
    const fileValuation = importValuation(planned, currency);
    const missingDates = planned.filter(p => p.dateMissing).length;
    const dateWarnings = missingDates ? [`${missingDates} row(s) lack a readable trade date. Import time is a placeholder; verify the original report before re-importing files processed by older versions.`] : [];
    let inserted = 0, skipped = 0;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const owner = await client.query('SELECT id, currency, cost_per_trade, micro_cost_per_trade, timezone FROM accounts WHERE id = $1 AND user_id = $2 FOR UPDATE', [account_id, user_id]);
      if (!owner.rows.length) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Account not found' });
      }
      // Recheck account, file and attempt in the same transaction as duplicate matching.
      const latest = (await client.query(
        'SELECT seq FROM account_attempts WHERE account_id=$1 ORDER BY seq DESC LIMIT 1',[account_id])).rows[0];
      const key = process.env.JWT_SECRET;
      if (!key || key.length < 32) throw new Error('Missing preview key');
      const signature = crypto.createHmac('sha256', key)
        .update(JSON.stringify(['import-preview-v1',user_id,owner.rows[0],latest?.seq ?? 1,sourceDigest])).digest('hex');
      if (JSON.stringify(owner.rows[0]) !== JSON.stringify(own.rows[0]) ||
          (!preview && (req.body.preview !== false || typeof req.body.previewToken?.signature !== 'string' ||
            !/^[0-9a-f]{64}$/.test(req.body.previewToken.signature) ||
            !crypto.timingSafeEqual(Buffer.from(signature),Buffer.from(req.body.previewToken.signature))))) {
        await client.query('ROLLBACK');
        return res.status(409).json({error:'Preview this file for the selected account before importing.'});
      }
      const decision = await matchImport(client, account_id, planned);
      if ('error' in decision) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: decision.error });
      }
      const { fresh } = decision;
      // A zero-write retry is safe. Any non-empty set must exactly match what the user saw.
      const selection = crypto.createHmac('sha256',key)
        .update(JSON.stringify([signature,fresh.map(t=>t.brokerTradeId)])).digest('hex');
      if (!preview && fresh.length && (typeof req.body.previewToken.selection !== 'string' ||
          !/^[0-9a-f]{64}$/.test(req.body.previewToken.selection) ||
          !crypto.timingSafeEqual(Buffer.from(selection),Buffer.from(req.body.previewToken.selection)))) {
        await client.query('ROLLBACK');
        return res.status(409).json({error:'Account history changed. Preview the file again.'});
      }
      const previewToken={signature,selection};
      skipped = planned.length - fresh.length;
      if (preview) {
        const unknown = [...new Set(planned.filter(p => !instrumentSpec(p.symbol)).map(p => p.symbol))];
        const withComm = planned.filter(p => p.commission != null);
        const commTotal = withComm.reduce((a, p) => a + Math.abs(p.commission as number), 0);
        // Only genuine execution times: a report-end or import-time placeholder is never shown as a trade time.
        const genuine = (p: Planned) => !p.dateMissing &&
          !['report-end', 'import-time'].includes(String((p.evidence as { entryDateBasis?: unknown }).entryDateBasis ?? 'trade'));
        const times = planned.filter(genuine).map(p => p.entry_time.getTime()).filter(Number.isFinite).sort((a, b) => a - b);
        const warnings: string[] = [...dateWarnings];
        const placeholderDated = planned.filter(p => !p.dateMissing && !genuine(p)).length;
        if (placeholderDated) warnings.push(`${placeholderDated} row(s) have no trade date of their own; the report period end is only a placeholder. They stay unallocated in daily reports and risk until their real dates are known.`);
        const discrepancyCount = planned.filter(({ evidence }) => evidence.broker.some(reported => {
          if (reported.provenance !== 'observed' || reported.currency !== evidence.currency || reported.basis === 'unspecified') return false;
          const comparable = reported.basis === 'net' ? evidence.netCents : evidence.grossCents;
          return comparable !== null && Math.abs(reported.value * 100 - comparable) >= 0.5;
        })).length;
        if (discrepancyCount) warnings.push(`${discrepancyCount} trade(s) differ from the broker on the same currency and P&L basis. Review the original fills before import.`);
        if (unknown.length) warnings.push(`No point value for ${unknown.join(', ')}: calculated P&L is unavailable. Original broker amounts are kept separately.`);
        const open = (extra.openPositions as any[] | undefined) ?? [];
        if (open.length) warnings.push(`${open.length} position${open.length === 1 ? ' is' : 's are'} still open at the end of the file (${open.map(o => `${o.symbol} ${o.qty > 0 ? '+' : ''}${o.qty}`).join(', ')}): not imported until closed.`);
        if (fileValuation.net_missing) warnings.push('Net P&L is unavailable where charges, currency or execution evidence are incomplete. No estimated fee was deducted.');
        if (planned.some(p => p.pnl == null)) warnings.push(`${planned.filter(p => p.pnl == null).length} trade(s) have no supported account-currency P&L. Check symbol, direction, fills and currency.`);
        await client.query('COMMIT');
        const newValuation = importValuation(fresh, currency);
        return res.json({
          preview: true, previewToken, mode, ...extra,
          trades: planned.length, newTrades: fresh.length, duplicates: planned.length - fresh.length, skippedRows,
          newValuation, fileValuation, pnlBasis: 'gross',
          pnlNew: newValuation.gross_pnl,
          pnlFile: fileValuation.gross_pnl,
          commissions: withComm.length ? { trades: withComm.length, total: Number(commTotal.toFixed(2)) } : null,
          firstTrade: times.length ? new Date(times[0]).toISOString() : null, lastTrade: times.length ? new Date(times[times.length - 1]).toISOString() : null,
          accountTimezone: own.rows[0].timezone ?? null,
          symbols: [...new Set(planned.map(p => p.symbol))].slice(0, 20),
          detectedColumns: Object.keys(col), warnings, errors: errors.slice(0, 10),
        });
      }

      const attemptId = fresh.length ? await getCurrentAttemptId(client, account_id) : null;
      for (const t of fresh) {
        const r = await client.query(
            `INSERT INTO trades (account_id, broker_trade_id, symbol, entry_time, exit_time,
               entry_price, exit_price, quantity, pnl, setup_tag, notes, attempt_id, financial_evidence)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
             ON CONFLICT (broker_trade_id) DO NOTHING RETURNING id`,
            [account_id, t.brokerTradeId, t.symbol, t.entry_time, t.exit_time,
             t.entry_price ?? 0, t.exit_price, t.quantity, t.pnl, t.setup, t.notes, attemptId, t.evidence]
          );
        if (!r.rowCount) {
          await client.query('ROLLBACK');
          return res.status(409).json({error:'Import identity conflict. Review the original broker file.'});
        }
        inserted++;
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    res.json({
      success: true, mode, ...extra, warnings: dateWarnings,
      inserted, skipped: skipped + skippedRows,
      tradesBuilt: planned.length, totalRows: rows.length - 1,
      fileValuation, pnlBasis: 'gross', totalPnl: fileValuation.gross_pnl,
      detectedColumns: Object.keys(col),
      errors: errors.slice(0, 10),
    });
  } catch (error: any) {
    console.error('CSV import failed');
    res.status(500).json({ error: 'Failed to import CSV' });
  }
});

export default router;
