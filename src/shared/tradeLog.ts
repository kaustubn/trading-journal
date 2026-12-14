import { reportMoney } from './dailyReports';
// The Trade Log uses the same columns, direction labels and CSV format on both sides.
export const PAGE_SIZE = 200;
export type SortKey = 'entry_time' | 'symbol' | 'pnl' | 'quantity' | 'setup_tag' | 'grade' | 'session' | 'test_type' | 'timeframe';

export const COLS: { key: SortKey | string; label: string; sortable?: boolean; right?: boolean }[] = [
  { key: 'entry_time', label: 'Date / Time', sortable: true },
  { key: 'symbol', label: 'Pair', sortable: true },
  { key: 'quantity', label: 'Qty', sortable: true, right: true },
  { key: 'entry_price', label: 'Entry', right: true },
  { key: 'exit_price', label: 'Exit', right: true },
  { key: 'pnl', label: 'P&L', sortable: true, right: true },
  { key: 'setup_tag', label: 'Setup', sortable: true },
  { key: 'grade', label: 'Grade', sortable: true },
  { key: 'session', label: 'Session', sortable: true },
  { key: 'test_type', label: 'Entry type', sortable: true },
  { key: 'timeframe', label: 'TF', sortable: true },
  { key: 'tf_align', label: 'Align', right: true },
  { key: 'planned_rr', label: 'R:R' },
  { key: 'tags', label: 'Tags' },
  { key: 'notes', label: 'Notes' },
];

export const sideOf = (t: any): string => {
    const tags: string[] = t.tags || [];
    if (tags.includes('Long')) return 'long';
    if (tags.includes('Short')) return 'short';
    const e = Number(t.entry_price), x = Number(t.exit_price), p = Number(t.pnl);
    if (Number.isFinite(e) && Number.isFinite(x) && Number.isFinite(p) && x !== e && p !== 0) return (x - e) * p > 0 ? 'long' : 'short';
    return '';
  };

type Row = Readonly<Record<string, any>>;
// Group repeated fields for compression on the paged table only. Row arrays
// remain valid during a rolling upgrade. No amount is recalculated here.
export type TradeColumns = Record<string, unknown[]>;
export function packTradePage(rows: Row[]): TradeColumns {
  return Object.fromEntries(Object.keys(rows[0] ?? {}).map(key => [key, rows.map(row => row[key])]));
}
export function unpackTradePage(data: TradeColumns | Row[]): Row[] {
  if (Array.isArray(data)) return data;
  const columns = Object.entries(data);
  const count = data.id?.length ?? 0;
  if (columns.some(([,values]) => values.length !== count)) throw new Error('Incomplete trade page');
  return Array.from({length: count}, (_,i) => Object.fromEntries(columns.map(([key,values]) => [key,values[i]])));
}

export function orderedTradeLogRows(rows: readonly Row[], q: string, f: Record<string,string>, key: SortKey, dir: number, locale?: string) {
  const needle = q.trim().toLowerCase();
  const filtered = needle || Object.values(f).some(Boolean) ? rows.filter(t => {
      if (f.session && t.session !== f.session) return false;
      if (f.test_type && t.test_type !== f.test_type) return false;
      if (f.timeframe && t.timeframe !== f.timeframe) return false;
      if (f.setup_tag && t.setup_tag !== f.setup_tag) return false;
      if (f.grade && t.grade !== f.grade) return false;
      if (f.result === 'win' && !(Number(t.pnl) > 0)) return false;
      if (f.result === 'loss' && !(Number(t.pnl) < 0)) return false;
      if (needle) {
        const hay = [t.symbol, sideOf(t), t.setup_tag, t.session, t.test_type, t.timeframe, t.planned_rr,
          (t.tags || []).join(' '), t.notes].join(' ').toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
  }) : rows;
  // The database already orders the common view, with a unique ID to break timestamp ties.
  const collator = new Intl.Collator(locale);
  const ordered = key === 'entry_time' && dir === -1 ? filtered : [...filtered].sort((a, b) => {
      const av = a[key], bv = b[key];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (key === 'pnl' || key === 'quantity') return (Number(av) - Number(bv)) * dir;
      return collator.compare(String(av), String(bv)) * dir;
  });
  return ordered;
}

export function tradeLogView(rows: readonly Row[], q: string, f: Record<string,string>, key: SortKey, dir: number, locale?: string) {
  const ordered = orderedTradeLogRows(rows, q, f, key, dir, locale);
  let cents=0n,wins=0,missing=0;
  for (const row of ordered) {
    const raw=row.pnl;
    const value=typeof raw==='string' && raw.trim()!=='' ? Number(raw) : raw;
    const minor=typeof value==='number' ? Math.round(value*100) : NaN;
    if (!Number.isSafeInteger(minor) || minor/100!==value) {missing++;continue;}
    cents+=BigInt(minor);
    if (minor>0) wins++;
  }
  const known=ordered.length-missing;
  const subtotal=reportMoney(cents,0);
  const setups = [...new Set(rows.map(r => r.setup_tag).filter(Boolean))];
  return { ordered, setups, totals: { n: ordered.length, pnl:known || !ordered.length ? subtotal : null, wins, missing, recordedTotal:reportMoney(cents,missing), winRate:known && !missing ? wins/known*100 : null } };
}

export function tradeLogCsv(rows: readonly Row[]): string {
  const lines = new Array<string>(rows.length + 1);
  lines[0] = COLS.map(c => c.label).join(',');
  const fields = new Array<string>(COLS.length);
  for (let i = 0; i < rows.length; i++) {
    for (let j = 0; j < COLS.length; j++) {
      const value = rows[i][COLS[j].key];
      const text = value == null ? '' : Array.isArray(value) ? value.join('; ') : String(value);
      fields[j] = text.includes('"') ? text.replace(/"/g, '""') : text;
    }
    lines[i + 1] = '"' + fields.join('","') + '"';
  }
  return lines.join('\n');
}
