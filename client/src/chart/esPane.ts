// ES (E-mini S&P 500) under the NQ chart (2026-11-28): the ES close for every NQ bar, the rolling
// NQ/ES correlation of bar returns, and SMT divergences (one index makes a new high / low over the
// lookback and the other doesn't). ES bars come from /api/bars?symbol=ES and stay in memory.
// Replay: only ES bars that ended at or before the revealed minute are used (no peeking); the cutoff
// is set by MarketChart's replay hooks, like the footprint's.
import axios from 'axios';
import { registerIndicator, KLineData } from 'klinecharts';
import { vixAt, vixRegime, VixRow } from '../../../src/shared/vixDaily';

type Row = [number, number, number, number, number, number];   // [t, o, h, l, c, v]
const cache = new Map<string, Map<number, Row>>();                // `${tf}|${rth}` -> bar start -> bar
const covered = new Map<string, Array<[number, number]>>();       // ranges already asked for
const inflight = new Set<string>();
const failed = new Map<string, number>();                         // range -> time of the failed request
let cutoff: number | null = null;
let version = 0;
const listeners = new Set<() => void>();

export const esVersion = () => version;

// daily VIX close (regime label in the legend), loaded once per page; see src/shared/vixDaily.ts
let vixRows: VixRow[] = [];
let vixAsked = 0;
function ensureVix() {
  if (vixRows.length || Date.now() - vixAsked < 5 * 60000) return;
  vixAsked = Date.now();
  const token = (() => { try { return localStorage.getItem('token'); } catch { return null; } })();
  axios.get<{ rows: VixRow[] }>('/api/bars/vix', { headers: token ? { Authorization: `Bearer ${token}` } : {} })
    .then(r => { vixRows = r.data.rows ?? []; version++; listeners.forEach(f => f()); }).catch(() => {});
}
export function onEs(f: () => void) { listeners.add(f); return () => { listeners.delete(f); }; }
/** Replay: hide ES bars that end after this time (null = live, show everything). */
export function setEsCutoff(ms: number | null) { cutoff = ms; }
const keyOf = (tf: number, rth: boolean) => `${tf}|${rth ? 1 : 0}`;
const isCovered = (k: string, a: number, b: number) => (covered.get(k) ?? []).some(([x, y]) => x <= a && y >= b);

/** Ask the server for ES bars in [from, to) once; listeners hear when they arrive. */
function ensure(tf: number, rth: boolean, from: number, to: number) {
  const k = keyOf(tf, rth);
  if (isCovered(k, from, to)) return;
  const id = `${k}|${from}|${to}`;
  if (inflight.has(id) || Date.now() - (failed.get(id) ?? 0) < 60000) return;
  inflight.add(id);
  const token = (() => { try { return localStorage.getItem('token'); } catch { return null; } })();
  axios.get<{ bars: Row[] }>('/api/bars', {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    params: { symbol: 'ES', tf: tf === 1440 ? 'D' : tf, from, to, limit: 5000, rth: rth ? 1 : undefined },
  }).then(r => {
    const m = cache.get(k) ?? new Map<number, Row>();
    for (const b of r.data.bars ?? []) m.set(b[0], b);
    cache.set(k, m);
    covered.set(k, [...(covered.get(k) ?? []), [from, to]]);
    version++;
    listeners.forEach(f => f());
  }).catch(() => { failed.set(id, Date.now()); })
    .finally(() => inflight.delete(id));
}

export interface EsPoint { es?: number; bear?: number; bull?: number; corr?: number; esHigh?: number; esLow?: number; }

/** Pearson correlation of two equal-length series (null when it can't be computed). */
export function correlation(a: number[], b: number[]): number | null {
  const n = a.length;
  if (n < 3 || b.length !== n) return null;
  let sa = 0, sb = 0;
  for (let i = 0; i < n; i++) { sa += a[i]; sb += b[i]; }
  const ma = sa / n, mb = sb / n;
  let cov = 0, va = 0, vb = 0;
  for (let i = 0; i < n; i++) { const da = a[i] - ma, db = b[i] - mb; cov += da * db; va += da * da; vb += db * db; }
  return va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : null;
}

/**
 * The pane's values for each NQ bar. `es[i]` is the ES bar that starts at the same time (or undefined).
 * SMT: NQ makes a new `look`-bar high and ES does not -> bearish dot; NQ makes a new low and ES does not
 * -> bullish dot (and the same with the roles swapped). Correlation uses bar-to-bar % changes over `win` bars.
 */
export function esPoints(nq: KLineData[], es: (Row | undefined)[], win: number, look = 20): EsPoint[] {
  const out: EsPoint[] = nq.map((_, i) => (es[i] ? { es: es[i]![4], esHigh: es[i]![2], esLow: es[i]![3] } : {}));
  const rN: (number | null)[] = nq.map((k, i) => (i && es[i] && es[i - 1] ? k.close / nq[i - 1].close - 1 : null));
  const rE: (number | null)[] = es.map((b, i) => (i && b && es[i - 1] ? b[4] / es[i - 1]![4] - 1 : null));
  for (let i = 0; i < nq.length; i++) {
    if (!es[i]) continue;
    if (i >= win) {
      const a: number[] = [], b: number[] = [];
      for (let j = i - win + 1; j <= i; j++) if (rN[j] != null && rE[j] != null) { a.push(rN[j]!); b.push(rE[j]!); }
      if (a.length >= Math.max(3, Math.floor(win * 0.8))) { const c = correlation(a, b); if (c != null) out[i].corr = c; }
    }
    if (i < look) continue;
    let nqHi = -Infinity, nqLo = Infinity, esHi = -Infinity, esLo = Infinity, gaps = 0;
    for (let j = i - look; j < i; j++) {
      nqHi = Math.max(nqHi, nq[j].high); nqLo = Math.min(nqLo, nq[j].low);
      if (es[j]) { esHi = Math.max(esHi, es[j]![2]); esLo = Math.min(esLo, es[j]![3]); } else gaps++;
    }
    if (gaps > look / 4) continue;                                  // not enough ES bars to compare
    const nqNewHi = nq[i].high > nqHi, esNewHi = es[i]![2] > esHi;
    const nqNewLo = nq[i].low < nqLo, esNewLo = es[i]![3] < esLo;
    if (nqNewHi !== esNewHi) out[i].bear = es[i]![2];               // one makes a new high, the other doesn't
    if (nqNewLo !== esNewLo) out[i].bull = es[i]![3];               // one makes a new low, the other doesn't
  }
  return out;
}

interface Ext { tfMin: number; rth?: boolean; v?: number }
export function registerEsPane() {
  registerIndicator<EsPoint, number, Ext>({
    name: 'JC_ES', shortName: 'ES', precision: 2, calcParams: [30],
    figures: [
      { key: 'es', title: 'ES: ', type: 'line' },
      { key: 'bear', title: '', type: 'circle', styles: () => ({ style: 'fill' as any, color: '#f23645', borderColor: '#f23645' }) },
      { key: 'bull', title: '', type: 'circle', styles: () => ({ style: 'fill' as any, color: '#089981', borderColor: '#089981' }) },
    ],
    // recalc when new ES bars arrive (v), the timeframe or the session filter changes, or the window changes
    shouldUpdate: (prev, cur) => {
      const calc = JSON.stringify(prev.calcParams) !== JSON.stringify(cur.calcParams)
        || prev.extendData?.v !== cur.extendData?.v || prev.extendData?.tfMin !== cur.extendData?.tfMin || prev.extendData?.rth !== cur.extendData?.rth;
      return { calc, draw: true };
    },
    calc: (dataList, indicator) => {
      const tf = indicator.extendData?.tfMin ?? 1, rth = !!indicator.extendData?.rth;
      const win = Math.max(5, Math.min(500, Number(indicator.calcParams[0]) || 30));
      if (!dataList.length) return [];
      ensure(tf, rth, dataList[0].timestamp, dataList[dataList.length - 1].timestamp + tf * 60000);
      ensureVix();
      const m = cache.get(keyOf(tf, rth));
      const span = (tf === 1440 ? 5 * 3600000 : tf * 60000);     // a daily bar is stamped at noon, ends ~5 h later
      const es = dataList.map(k => {
        const b = m?.get(k.timestamp);
        return b && (cutoff == null || k.timestamp + span <= cutoff) ? b : undefined;
      });
      return esPoints(dataList, es, win);
    },
    createTooltipDataSource: ({ chart, indicator, crosshair }) => {
      const res = indicator.result as EsPoint[];
      const i = crosshair?.dataIndex ?? res.length - 1;
      const p = res[i] ?? {};
      const fmt = (n?: number) => (n == null ? '–' : n.toFixed(2));
      const legends = [
        { title: 'ES: ', value: fmt(p.es) },
        { title: `Corr(${indicator.calcParams[0]}): `, value: p.corr == null ? '–' : p.corr.toFixed(2) },
      ];
      const bar = chart.getDataList()[i];
      if (bar && vixRows.length) {
        const at = cutoff != null ? Math.min(bar.timestamp, cutoff) : bar.timestamp;   // replay: nothing after the revealed minute
        const v = vixAt(vixRows, at);
        if (v) legends.push({ title: 'VIX (last close): ', value: `${v.close.toFixed(2)} ${vixRegime(v.close)}` });
      }
      if (p.bear != null) legends.push({ title: 'SMT: ', value: 'new high not confirmed' });
      if (p.bull != null) legends.push({ title: 'SMT: ', value: 'new low not confirmed' });
      const none = res.length > 0 && res.every(r => r.es == null);
      const note = none ? ' no ES bars for these dates' : cutoff != null ? ' finished bars only (replay)' : '';
      return { name: 'ES (S&P 500)', calcParamsText: note, features: [], legends };
    },
  });
}
