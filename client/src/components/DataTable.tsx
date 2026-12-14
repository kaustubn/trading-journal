import { useState, useEffect, useRef, useMemo } from 'react';
import { canOpenOnChart, openOnChart } from '../utils/chartLink';
import axios from 'axios';
import { money, num } from '../utils/format';
import { useOptions, values } from '../utils/options';
import { Download, CandlestickChart, ArrowUp, ArrowDown, Table2 } from 'lucide-react';
import TradeDetail from './TradeDetail';
import { EmptyState } from './ui';
import { COLS, unpackTradePage, type TradeColumns, PAGE_SIZE as PAGE, sideOf, type SortKey } from '../../../src/shared/tradeLog';
import './DataTable.css';

interface Props {
  token: string;
  account_id: number;
  accountName?: string;
  attempt?: number | null;
}


interface LogPage {
  data: any[];
  totals: { currency?: string; net_pnl:number|null; pnl: number | null; recordedTotal:number|null; missing:number; wins: number; n: number; winRate: number|null };
  setups: string[]; revision: string; page: number; sourceCount: number;
}

export default function DataTable(props: Props) {
  return <AccountTradeLog key={JSON.stringify([props.account_id, props.attempt, props.token])} {...props} />;
}

function AccountTradeLog({ token, account_id, accountName, attempt }: Props) {
  const [result, setResult] = useState<LogPage | null>(null);
  const [error, setError] = useState('');
  const [exportError, setExportError] = useState(false);
  const [page, setPage] = useState(0);
  const revision = useRef<string | undefined>(undefined);
  const exportRequest = useRef<AbortController | null>(null);
  useEffect(() => () => exportRequest.current?.abort(), []);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [f, setF] = useState<Record<string, string>>({ session: '', test_type: '', timeframe: '', setup_tag: '', grade: '', result: '' });
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'entry_time', dir: -1 });
  const opts = useOptions();
  const [open, setOpen] = useState<any | null>(null);   // trade open in the review popup
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setExportError(false);
    axios.get<Omit<LogPage,'data'> & {data: TradeColumns | LogPage['data']}>('/api/trades', {
      signal: controller.signal, headers: { Authorization: `Bearer ${token}` },
      params: { basis:'net', view:'table', account_id, attempt: attempt || undefined, page, q, ...f, sort: sort.key, dir: sort.dir, locale: navigator.language, revision: revision.current },
    }).then(({data}) => {
      if (controller.signal.aborted) return;
      revision.current = data.revision;
      setResult({...data, data: unpackTradePage(data.data)});
      setLoading(false);
    }).catch(e => {
      if (controller.signal.aborted) return;
      setResult(null);
      if (e.response?.status === 409) {
        revision.current = undefined;
        setPage(0);
        setReload(n => n + 1);
      } else {
        setLoading(false);
        setError('Could not load the trade log.');
      }
    });
    return () => controller.abort();
  }, [account_id, attempt, token, reload, page, q, f, sort]);

  const pageRows = result?.data ?? [];
  const renderedRows = useMemo(() => pageRows.map(t => (
                <tr key={t.id} className="dt-row" onClick={() => setOpen(t)} title="Click to review this trade">
                  <td className="nowrap">
                    {canOpenOnChart(t.symbol) && (
                      <button className="dt-chart-btn" title="Open on the market chart" aria-label="Open on the market chart" onClick={e => { e.stopPropagation(); openOnChart(t.id); }}><CandlestickChart className="ic-sm" /></button>
                    )}
                    <button className="dt-review" aria-label={`Review ${t.symbol} trade ${t.id}`} onClick={e => { e.stopPropagation(); setOpen(t); }}>
                      {t.entry_time && Number.isFinite(Date.parse(t.entry_time)) ? new Date(t.entry_time).toLocaleString() : 'Date unavailable'}
                    </button>
                  </td>
                  <td className="strong">{t.symbol}{sideOf(t) && <span className={`dt-side ${sideOf(t)}`}>{sideOf(t) === 'long' ? 'L' : 'S'}</span>}</td>
                  <td className="r">{t.quantity}</td>
                  <td className="r">{t.entry_price != null ? num(t.entry_price).toFixed(2) : ''}</td>
                  <td className="r">{t.exit_price != null ? num(t.exit_price).toFixed(2) : ''}</td>
                  <td className={`r strong ${t.net_pnl == null || Number(t.net_pnl) === 0 ? '' : Number(t.net_pnl) > 0 ? 'pos' : 'neg'}`}>{t.net_pnl != null ? money(t.net_pnl, 2, t.currency+' ') : 'n/a'}{t.net_pnl==null && t.pnl!=null && <small> · Recorded {money(t.pnl,2,t.currency+' ')}</small>}</td>
                  <td className="nowrap">{t.setup_tag || ''}</td>
                  <td>{t.grade ? <span className={`dt-grade g-${t.grade}`}>{t.grade}</span> : ''}</td>
                  <td>{t.session || ''}</td>
                  <td>{t.test_type || ''}</td>
                  <td>{t.timeframe || ''}</td>
                  <td className="r">{t.tf_align ?? ''}</td>
                  <td>{t.planned_rr || ''}</td>
                  <td className="dim">{(t.tags || []).join(', ')}</td>
                  <td className="dim dt-notes" title={t.notes || ''}>{t.notes || ''}</td>
                </tr>
              )), [pageRows]);
  const totals = result?.totals ?? { currency:undefined,net_pnl:null,pnl:null,recordedTotal:null,missing:0,n:0,winRate:null };
  const current = result?.page ?? 0;
  const pages = Math.max(1, Math.ceil(totals.n / PAGE));
  const setups = result?.setups ?? [];
  const downloadCsv = async () => {
    setExportError(false);
    exportRequest.current?.abort();
    const controller = new AbortController();
    exportRequest.current = controller;
    try {
      const {data: blob} = await axios.get<Blob>('/api/trades', {
        headers: { Authorization: `Bearer ${token}` }, responseType: 'blob', signal: controller.signal,
        params: { basis:'net', account_id, attempt: attempt || undefined, page: 0, q, ...f, sort: sort.key, dir: sort.dir, locale: navigator.language, format: 'csv', revision: result?.revision },
      });
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(accountName || 'trades').replace(/\s+/g, '_')}_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (e) {
      if (controller.signal.aborted) return;
      if (axios.isAxiosError(e) && e.response?.status === 409) {
        revision.current = undefined;
        setPage(0);
        setReload(n => n + 1);
      } else setExportError(true);
    }
  };

  const setFilter = (k: string, v: string) => { setPage(0); setF(p => ({ ...p, [k]: p[k] === v ? '' : v })); };
  const toggleSort = (k: SortKey) => { setPage(0); setSort(s => s.key === k ? { key: k, dir: s.dir === 1 ? -1 : 1 } : { key: k, dir: -1 }); };
  const anyFilter = q.trim() !== '' || Object.values(f).some(Boolean);

  const Chips = ({ label, k, list }: { label: string; k: string; list: string[] }) => (
    list.length === 0 ? null : (
      <div className="dt-frow">
        <span className="dt-flabel">{label}</span>
        <div className="dt-fchips">
          {list.map(o => (
            <button key={o} aria-pressed={f[k] === o} className={`dt-chip ${f[k] === o ? 'on' : ''}`} onClick={() => setFilter(k, o)}>{o}</button>
          ))}
        </div>
      </div>
    )
  );


  return (
    <div className="datatable">
      <div className="dt-head">
        <p className="dt-sub">
          {accountName || 'This account'}{attempt ? ' · the run selected on the Dashboard' : ' · all runs'}. Click any row to review and tag that trade.
        </p>
        <button className="dt-export" onClick={downloadCsv} disabled={loading || !result || !totals.n}>
          <Download className="ic-sm" /> Export journal CSV ({totals.n.toLocaleString()})
        </button>
      </div>

      <div className="dt-filters">
        <input aria-label="Search trades" className="dt-search" value={q} onChange={e => { setPage(0); setQ(e.target.value); }}
          placeholder="Search pair, setup, notes, tags…" />
        <Chips label="Session" k="session" list={values(opts, 'session')} />
        <Chips label="Entry type" k="test_type" list={values(opts, 'test_type')} />
        <Chips label="Timeframe" k="timeframe" list={values(opts, 'timeframe')} />
        <Chips label="Setup" k="setup_tag" list={setups} />
        <Chips label="Grade" k="grade" list={['A', 'B', 'C']} />
        <Chips label="Result" k="result" list={['win', 'loss']} />
        {anyFilter && (
          <button className="dt-clear" onClick={() => { setPage(0); setQ(''); setF({ session: '', test_type: '', timeframe: '', setup_tag: '', grade: '', result: '' }); }}>
            Clear all filters
          </button>
        )}
      </div>

      {result && <div className="dt-summary">
        <span><b>{totals.n.toLocaleString()}</b> trades</span>
        <span title="Confirmed net after charges. CSV retains recorded amounts.">Net P&amp;L <b className={totals.net_pnl==null ? '' : totals.net_pnl>=0 ? 'pos' : 'neg'}>{totals.net_pnl==null?'n/a':money(totals.net_pnl,2,totals.currency+' ')}</b>{totals.missing>0 && <small> · {totals.missing} unknown{totals.pnl!==null && <> · Known subtotal {money(totals.pnl,2,totals.currency+' ')}</>}</small>}</span>
        <span>Win rate <b>{totals.winRate===null ? '—' : totals.winRate.toFixed(0)+'%'}</b></span>
      </div>}
      {exportError && <p role="alert">Could not export the trade log. <button onClick={downloadCsv}>Retry export</button></p>}
      {error && <p role="alert">{error} <button onClick={() => setReload(n => n + 1)}>Retry</button></p>}
      {loading && !result ? (
        <p className="dt-empty" role="status">Loading…</p>
      ) : !result ? null : totals.n === 0 ? (
        result?.sourceCount === 0
          ? <EmptyState icon={Table2} title="No trades in this account yet">Use <b>Import</b> in the top bar to load a broker CSV, or <b>Add trade</b> to log one by hand.</EmptyState>
          : <p className="dt-empty">No trades match these filters. Clear a filter or the search box.</p>
      ) : (
        <div className="dt-wrap" aria-busy={loading}>
          <table className="dt-table">
            <thead>
              <tr>
                {COLS.map(c => (
                  <th key={c.key as string} className={`${c.right ? 'r' : ''} ${c.sortable ? 'sortable' : ''}`}
                    aria-sort={c.sortable && sort.key === c.key ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined}>
                    {c.sortable ? <button className="dt-sort-button" onClick={() => toggleSort(c.key as SortKey)}>
                      {c.key==='pnl'?'Net P&L':c.label}{sort.key === c.key && (sort.dir === 1 ? <ArrowUp aria-hidden="true" className="ic-sm dt-sort" /> : <ArrowDown aria-hidden="true" className="ic-sm dt-sort" />)}
                    </button> : c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {renderedRows}
            </tbody>
          </table>
          {pages > 1 && (
            <div className="dt-pager">
              <button onClick={() => setPage(0)} disabled={current === 0}>First</button>
              <button onClick={() => setPage(Math.max(0, current - 1))} disabled={current === 0}>Prev</button>
              <span>Rows {(current * PAGE + 1).toLocaleString()}–{Math.min(totals.n, (current + 1) * PAGE).toLocaleString()} of {totals.n.toLocaleString()}</span>
              <button onClick={() => setPage(Math.min(pages - 1, current + 1))} disabled={current >= pages - 1}>Next</button>
              <button onClick={() => setPage(pages - 1)} disabled={current >= pages - 1}>Last</button>
            </div>
          )}
        </div>
      )}
      {open && (
        <TradeDetail trade={open} onClose={() => setOpen(null)} onSaved={() => { setOpen(null); revision.current = undefined; setPage(0); setReload(r => r + 1); }} />
      )}
    </div>
  );
}
