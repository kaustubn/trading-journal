// Goals: "I want to make X by date D — how?" Turns the goal into plans built from your own trades on this account
// (size, target and stop in points, trades per day), shows the win rate each needs and how often it got there in a
// simulation, and tracks saved goals against the account's real P&L. Estimates, not promises: you decide and trade.
import { useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import { Flag, Trash2 } from 'lucide-react';
import { baseline as emptyBaseline, Baseline, STYLES, styleLevels, estimateWinRate, plan, tradingDays, progress, PlanResult, dayTargets, convert, schedule, tradingDayList, suggestStyles } from '../../../src/shared/goalPlanner';
import { money, curSymbol } from '../utils/format';
import { EmptyState } from './ui';
import '../styles/Goals.css';

interface Acct { currency: string | null; costPerTrade: number; type?: string; dailyLossLimit: number | null; maxDrawdown: number | null; startingBalance: number | null; profitTarget: number | null }
interface SavedGoal { id: number; title: string | null; amount: number; start_date: string; end_date: string; plan: any; pnl: number; trades: number }
interface PlanEdit { targetPts: string; stopPts: string; tradesPerDay: string; lots: string }

const today = () => new Date().toLocaleDateString('en-CA');
const plusDays = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toLocaleDateString('en-CA'); };
const numOr = (s: string, d: number | null): number | null => { const n = Number(s); return s.trim() !== '' && Number.isFinite(n) ? n : d; };
const pctTxt = (x: number | null | undefined) => (x == null ? '—' : `${Math.round(x * 100)}%`);
const pts = (x: number | null | undefined) => (x == null ? '—' : `${+x.toFixed(2)} pts`);
const VERDICT: Record<PlanResult['verdict'], string> = {
  realistic: 'Realistic', stretch: 'Stretch', unrealistic: 'Unlikely', dangerous: 'Too risky', 'no-edge': 'Need data', invalid: '—',
};
const goalCurrency = (c?: string | null) => c && ['USD', 'CAD', 'INR'].includes(c) ? c : '';
const QUICK = [['1 week', 7], ['2 weeks', 14], ['1 month', 30], ['3 months', 91]] as const;

export default function GoalsPage({ token, account_id }: { token: string; account_id: number | null }) {
  const auth = { headers: { Authorization: `Bearer ${token}` } };
  const [b, setB] = useState<Baseline | null>(null);
  const [acct, setAcct] = useState<Acct | null>(null);
  const [symbol, setSymbol] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [goals, setGoals] = useState<SavedGoal[]>([]);
  const [reload, setReload] = useState(0);
  const [amount, setAmount] = useState('');
  const [end, setEnd] = useState(plusDays(14));
  const [title, setTitle] = useState('');
  const [as, setAs] = useState({ winRate: '', lotPv: '', costPerLot: '', dailyLossLimit: '', maxDrawdown: '', maxLots: '' });
  const [edits, setEdits] = useState<Record<string, PlanEdit>>({});
  const [chosen, setChosen] = useState('');
  const [saving, setSaving] = useState(false);
  const [fx, setFx] = useState<{ cad: Record<string, number>; live: boolean } | null>(null);
  const [withdrawCurrency, setCur] = useState<string | null>(null);
  const [keep, setKeep] = useState('100');         // % of profit you keep (prop firm profit split)
  const [day, setDay] = useState({ green: '', pf: '' });
  const [mode, setMode] = useState<'flat' | 'compound'>('flat');
  const [startBal, setStartBal] = useState('');
  const [showAllDays, setShowAllDays] = useState(false);

  useEffect(() => {
    if (!account_id) return;
    setErr(''); setB(null); setEdits({}); setChosen('');
    axios.get(`/api/goals/baseline/${account_id}`, auth).then(r => {
      setB(r.data.baseline); setAcct(r.data.account); setSymbol(r.data.symbol); setFx(r.data.fx ?? null); setDay({ green: '', pf: '' });
      setStartBal(r.data.account?.startingBalance ? String(r.data.account.startingBalance) : '');
      const a: Acct = r.data.account;
      setAs({ winRate: '', lotPv: r.data.baseline.lotPv ? String(+r.data.baseline.lotPv.toFixed(2)) : '',
        costPerLot: a.costPerTrade ? String(a.costPerTrade) : '0',
        dailyLossLimit: a.dailyLossLimit ? String(a.dailyLossLimit) : '', maxDrawdown: a.maxDrawdown ? String(a.maxDrawdown) : '', maxLots: '' });
    }).catch(e => setErr(e?.response?.data?.error || 'Could not load your numbers.'));
  }, [account_id, token]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!account_id) return;
    axios.get('/api/goals', { ...auth, params: { account_id } }).then(r => setGoals(r.data.goals || [])).catch(() => setGoals([]));
  }, [account_id, token, reload]); // eslint-disable-line react-hooks/exhaustive-deps

  const base = b ?? emptyBaseline([]);
  const fallbackStop = symbol && /^M?ES$/.test(symbol) ? 5 : symbol && /^M?NQ$/.test(symbol) ? 15 : 10;
  const days = tradingDays(today(), end);
  const acctCur = goalCurrency(acct?.currency);
  const cur = withdrawCurrency ?? acctCur;
  const entered = numOr(amount, 0) ?? 0;
  // prop accounts pay out a share of the profit; your own accounts (e.g. the INR one) keep all of it
  const isProp = acct?.type === 'simulation' || acct?.profitTarget != null;
  const keepPct = isProp ? Math.min(100, Math.max(1, numOr(keep, 100) ?? 100)) : 100;
  const goal = (() => {                             // what the account itself has to make, in its own currency
    const gross = entered / (keepPct / 100);
    if (cur === acctCur) return gross;
    const v = fx ? convert(gross, cur, acctCur, fx.cad) : NaN;
    return Number.isFinite(v) ? v : 0;
  })();
  const inCur = (v: number, c: string) => goalCurrency(c) ? money(v, 0, curSymbol(c)) : 'unavailable';
  // Saved amounts are in the original account currency, independent of the new draft.
  const savedAmount = (g: SavedGoal) => inCur(g.amount, g.plan?.withdraw?.accountCurrency ?? acctCur);
  /** An account-currency amount shown in the currency picked for the goal, so the whole page uses one currency. */
  const disp = (v: number) => {
    if (cur === acctCur || !fx) return inCur(v, acctCur);
    const x = convert(v, acctCur, cur, fx.cad);
    return Number.isFinite(x) ? inCur(x, cur) : inCur(v, acctCur);
  };
  const greenRate = (() => { const t = numOr(day.green, null); return t != null ? t / 100 : b?.greenDayRate ?? null; })();
  const pfDay = numOr(day.pf, null) ?? b?.dayProfitFactor ?? null;
  const dt = greenRate != null && pfDay != null ? dayTargets(goal, days, greenRate, pfDay) : null;
  const dates = useMemo(() => tradingDayList(today(), end), [end]);
  const sched = useMemo(() => schedule(dates, goal, mode, numOr(startBal, null), greenRate, pfDay), [dates, goal, mode, startBal, greenRate, pfDay]);
  const ideas = useMemo(() => (b ? suggestStyles({ goal, days, b, cost: (numOr(as.costPerLot, 0) ?? 0) * (b.typicalLots ?? 1),
    winRate: numOr(as.winRate, null) != null ? Math.min(0.99, Math.max(0.01, numOr(as.winRate, 50)! / 100)) : null,
    dailyLossLimit: numOr(as.dailyLossLimit, null), maxDrawdown: numOr(as.maxDrawdown, null) }) : null),
  [b, goal, days, as]); // eslint-disable-line react-hooks/exhaustive-deps
  const lotPv = numOr(as.lotPv, null);
  const sizeName = base.sizeStep > 1 ? `lot (${base.sizeStep} qty)` : 'contract';

  const rows = useMemo(() => [...STYLES, { key: 'custom', name: 'My own plan', blurb: 'Your own target, stop, trades per day and size.', stopMult: 1, rr: 2, tradesPerDay: 1 }].map(s => {
    const lv = styleLevels(s, base, fallbackStop);
    const e = edits[s.key] ?? { targetPts: String(lv.targetPts), stopPts: String(lv.stopPts), tradesPerDay: String(s.tradesPerDay), lots: '' };
    const T = numOr(e.targetPts, 0)!, S = numOr(e.stopPts, 0)!;
    const typed = numOr(as.winRate, null);
    const w = typed != null ? Math.min(0.99, Math.max(0.01, typed / 100)) : estimateWinRate(base, T, S);
    const r = plan({ goal, days, targetPts: T, stopPts: S, tradesPerDay: numOr(e.tradesPerDay, 0)!, lots: numOr(e.lots, null),
      winRate: w, lotPv: lotPv ?? 0, costPerLot: numOr(as.costPerLot, 0)!, dailyLossLimit: numOr(as.dailyLossLimit, null),
      maxDrawdown: numOr(as.maxDrawdown, null), maxLots: numOr(as.maxLots, null) });
    return { s, e, w, r };
  }), [b, edits, as, goal, days, lotPv, fallbackStop]); // eslint-disable-line react-hooks/exhaustive-deps

  const setEdit = (key: string, cur: PlanEdit, k: keyof PlanEdit, v: string) => setEdits({ ...edits, [key]: { ...cur, [k]: v } });

  const save = async () => {
    const row = rows.find(x => x.s.key === chosen);
    if (!account_id || !(goal > 0) || days < 1) { setErr('Enter a goal amount and a date in the future.'); return; }
    setSaving(true); setErr('');
    const withdraw = { amount: entered, currency: cur, keepPct, accountCurrency: acctCur };
    const p = row ? { style: row.s.key, name: row.s.name, targetPts: +row.e.targetPts, stopPts: +row.e.stopPts, tradesPerDay: +row.e.tradesPerDay,
      lots: row.r.lots, sizeName, winRate: row.w, pReach: row.r.pReach, riskPerTrade: row.r.riskPerTrade, withdraw } : { withdraw };
    try {
      await axios.post('/api/goals', { account_id, title: title || null, amount: Math.round(goal * 100) / 100, start_date: today(), end_date: end, plan: p }, auth);
      setAmount(''); setTitle(''); setChosen(''); setReload(x => x + 1);
    } catch (e: any) { setErr(e?.response?.data?.error || 'Could not save the goal.'); }
    setSaving(false);
  };
  const del = async (g: SavedGoal) => {
    if (!window.confirm(`Delete the goal "${g.title || savedAmount(g)}"?`)) return;
    await axios.delete(`/api/goals/${g.id}`, auth).catch(() => alert('Could not delete the goal.'));
    setReload(x => x + 1);
  };

  if (!account_id) return <EmptyState icon={Flag} title="Pick an account">Goals use the trades of the account selected on the left.</EmptyState>;

  if (!acct) return <p role="status">{err || 'Loading account currency…'}</p>;
  if (!acctCur) return <p role="status">Account currency unavailable. Check this account’s settings before planning a goal.</p>;
  return (
    <div className="gl">
      {goals.length > 0 && (
        <section className="gl-card">
          <h3>Your goals</h3>
          {goals.map(g => {
            if (g.plan?.withdraw?.accountCurrency != null && g.plan.withdraw.accountCurrency !== acctCur) {
              return <div className="gl-goal" key={g.id}>{g.title || 'Saved goal'} · {savedAmount(g)} · Progress unavailable. The saved currency differs from this account.</div>;
            }
            const left = tradingDays(today() > g.start_date ? today() : g.start_date, g.end_date);
            const pr = progress(g.amount, g.pnl, left, tradingDays(g.start_date, g.end_date));
            return (
              <div className="gl-goal" key={g.id}>
                <div className="gl-between">
                  <strong>{g.title || (g.plan?.withdraw ? `Withdraw ${inCur(g.plan.withdraw.amount, g.plan.withdraw.currency)}` : `Make ${savedAmount(g)}`)}</strong>
                  <span className={`gl-pill ${pr.status}`}>{{ done: 'Reached', missed: 'Missed', ahead: 'On pace', behind: 'Behind pace' }[pr.status]}</span>
                </div>
                <div className="gl-bar"><div style={{ width: `${Math.max(0, Math.min(100, pr.pct * 100))}%` }} /></div>
                <div className="gl-dim">
                  {inCur(g.pnl, acctCur)} of {savedAmount(g)} ({Math.round(pr.pct * 100)}%) · {g.trades} trades · {g.start_date} → {g.end_date} · {left} trading days left
                  {pr.needPerDay != null && pr.status !== 'done' && <> · need {inCur(pr.needPerDay, acctCur)}/day</>}
                </div>
                {g.plan?.withdraw && g.plan.withdraw.currency !== acctCur && <div className="gl-dim">Withdrawal {inCur(g.plan.withdraw.amount, g.plan.withdraw.currency)}{g.plan.withdraw.keepPct < 100 ? ` (you keep ${g.plan.withdraw.keepPct}%)` : ''} = {savedAmount(g)} profit in this account at the rate on the day you set it.</div>}
                {g.plan?.name && <div className="gl-dim">Plan: {g.plan.name} — {g.plan.lots} {g.plan.sizeName}{g.plan.lots === 1 ? '' : 's'}, target {pts(g.plan.targetPts)}, stop {pts(g.plan.stopPts)}, {g.plan.tradesPerDay} trade{g.plan.tradesPerDay === 1 ? '' : 's'}/day</div>}
                <button className="gl-icon" onClick={() => del(g)} aria-label="Delete goal" title="Delete"><Trash2 size={14} /></button>
              </div>
            );
          })}
        </section>
      )}

      <section className="gl-card">
        <h3>New goal</h3>
        <div className="gl-form">
          <label>Amount to withdraw<span className="gl-amt">
            <input inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} placeholder="e.g. 2000" />
            <select value={cur} onChange={e => setCur(e.target.value)} aria-label="Currency">
              {['CAD', 'USD', 'INR'].map(c => <option key={c} value={c}>{c}</option>)}
            </select></span></label>
          {isProp && <label>You keep (% of profit, prop split)<input inputMode="decimal" value={keep} onChange={e => setKeep(e.target.value)} title="Prop firms usually pay out 80–90% of the profit." /></label>}
          <label>By<input type="date" value={end} min={plusDays(1)} onChange={e => setEnd(e.target.value)} /></label>
          <label>Name (optional)<input value={title} maxLength={100} onChange={e => setTitle(e.target.value)} placeholder="e.g. December payout" /></label>
        </div>
        <div className="gl-row">
          {QUICK.map(([l, n]) => <button key={l} className={`gl-chip${end === plusDays(n) ? ' on' : ''}`} onClick={() => setEnd(plusDays(n))}>{l}</button>)}
          {acct?.profitTarget ? <button className="gl-chip" onClick={() => { setCur(acctCur); setAmount(String(acct.profitTarget)); }}>Use prop target ({inCur(acct.profitTarget, acctCur)})</button> : null}
          <span className="gl-dim">{days} trading days{goal > 0 && days > 0 ? ` · ${disp(goal / days)} a day` : ''}</span>
        </div>
        {entered > 0 && (cur !== acctCur || keepPct < 100) && (
          <p className="gl-dim gl-conv">
            {inCur(entered, cur)} to withdraw{keepPct < 100 ? ` at a ${keepPct}% split` : ''} = <b>{goal > 0 ? inCur(goal, acctCur) : '—'}</b> profit needed in this {acctCur} account
            {cur !== acctCur && fx ? <> · 1 {cur} = {curSymbol(acctCur)}{(convert(1, cur, acctCur, fx.cad)).toFixed(acctCur === 'INR' ? 2 : 4)}{fx.live ? ' (today)' : ' (approximate: live rate unavailable)'}</> : null}
          </p>
        )}
      </section>

      <section className="gl-card">
        <h3>Your numbers <span className="gl-dim">last 120 days on this account{symbol ? ` · mostly ${symbol}` : ''}</span></h3>
        {err && <p className="gl-err">{err}</p>}
        {!b ? <p className="gl-dim">Loading…</p> : (
          <>
            <div className="gl-stats">
              <Stat k="Trades" v={String(base.trades)} />
              <Stat k="Win rate" v={pctTxt(base.winRate)} />
              <Stat k="Avg win" v={pts(base.avgWinPts)} />
              <Stat k="Avg loss" v={pts(base.avgLossPts)} />
              <Stat k="Trades a day" v={base.tradesPerDay == null ? '—' : base.tradesPerDay.toFixed(1)} />
              <Stat k="Green days" v={pctTxt(base.greenDayRate)} />
              <Stat k="Profit factor (trades)" v={base.profitFactor == null ? '—' : base.profitFactor.toFixed(2)} />
              <Stat k="Usual size" v={base.typicalLots == null ? '—' : `${base.typicalLots} ${sizeName}${base.typicalLots === 1 ? '' : 's'}`} />
            </div>
            {base.trades < 10 && <p className="gl-warn">Fewer than 10 closed trades here, so your win rate can't be measured yet. Type a win rate below to try plans.</p>}
            <details className="gl-assume">
              <summary>Assumptions (change any; amounts in the account's own currency, {acctCur})</summary>
              <div className="gl-form">
                <label>Win rate % (blank = estimate from your trades)<input inputMode="decimal" value={as.winRate} onChange={e => setAs({ ...as, winRate: e.target.value })} placeholder="auto" /></label>
                <label>{acctCur} per point per {sizeName}<input inputMode="decimal" value={as.lotPv} onChange={e => setAs({ ...as, lotPv: e.target.value })} placeholder="NQ 20, MNQ 2, ES 50" /></label>
                <label>Costs per {sizeName} per trade ({acctCur})<input inputMode="decimal" value={as.costPerLot} onChange={e => setAs({ ...as, costPerLot: e.target.value })} /></label>
                <label>Daily loss limit ({acctCur}, blank = none)<input inputMode="decimal" value={as.dailyLossLimit} onChange={e => setAs({ ...as, dailyLossLimit: e.target.value })} /></label>
                <label>Max drawdown ({acctCur}, blank = none)<input inputMode="decimal" value={as.maxDrawdown} onChange={e => setAs({ ...as, maxDrawdown: e.target.value })} /></label>
                <label>Most {sizeName}s you'd trade<input inputMode="numeric" value={as.maxLots} onChange={e => setAs({ ...as, maxLots: e.target.value })} placeholder="no limit" /></label>
              </div>
              <p className="gl-dim">Win rate for each plan = the coin-flip chance for its target and stop plus your edge over a coin flip at your own average win and loss. Bigger targets win less often.</p>
            </details>
          </>
        )}
      </section>

      {b && (
        <section className="gl-card">
          <h3>What your days need to look like <span className="gl-dim">from your green-day rate and profit factor</span></h3>
          <div className="gl-form">
            <label>Green days (% of days)<input inputMode="decimal" value={day.green} placeholder={b.greenDayRate != null ? String(Math.round(b.greenDayRate * 100)) : 'e.g. 55'} onChange={e => setDay({ ...day, green: e.target.value })} /></label>
            <label>Profit factor by day (money won ÷ money lost)<input inputMode="decimal" value={day.pf} placeholder={b.dayProfitFactor != null ? b.dayProfitFactor.toFixed(2) : 'e.g. 1.5'} onChange={e => setDay({ ...day, pf: e.target.value })} /></label>
          </div>
          {!(goal > 0) || days < 1 ? <p className="gl-dim">Enter an amount and a date above.</p>
            : greenRate == null || pfDay == null ? <p className="gl-warn">Not enough trading days on this account to measure these. Type a green-day % and a profit factor.</p>
            : !dt ? <p className="gl-warn">Green days must be between 1% and 99%, and the profit factor more than 0.</p>
            : !dt.ok ? <p className="gl-warn">{dt.why}</p>
            : (
              <>
                <div className="gl-daygrid">
                  <div className="gl-day green">
                    <span>On each green day make at least</span>
                    <strong>{disp(dt.perGreenDay)}</strong>
                    <em>about {Math.round(dt.greenDays)} of {days} days</em>
                    {b.avgGreenDay != null && <em>your average green day now: {disp(b.avgGreenDay)}</em>}
                  </div>
                  <div className="gl-day red">
                    <span>On each red day lose at most</span>
                    <strong>{disp(dt.perRedDay)}</strong>
                    <em>about {Math.round(dt.redDays)} of {days} days</em>
                    {b.avgRedDay != null && <em>your average red day now: -{disp(b.avgRedDay)}</em>}
                  </div>
                </div>
                <p className="gl-dim">Total won on green days {disp(dt.won)} − total lost on red days {disp(dt.lost)} = {disp(goal)}. A day profit factor of {pfDay.toFixed(2)} means you make {pfDay.toFixed(2)}× what you lose. Blank boxes use your last 120 days ({Math.round((b.greenDayRate ?? 0) * 100)}% green days{b.dayProfitFactor != null ? `, day profit factor ${b.dayProfitFactor.toFixed(2)}` : ''}).</p>
              </>
            )}
        </section>
      )}

      {b && goal > 0 && sched.rows.length > 0 && (
        <section className="gl-card">
          <h3>Day by day <span className="gl-dim">{mode === 'compound' && sched.dailyPct != null ? `${(sched.dailyPct * 100).toFixed(2)}% of the balance each day` : `${disp(goal / sched.rows.length)} each trading day`}</span></h3>
          <div className="gl-row">
            <button className={`gl-chip${mode === 'flat' ? ' on' : ''}`} onClick={() => setMode('flat')}>Same amount every day</button>
            <button className={`gl-chip${mode === 'compound' ? ' on' : ''}`} onClick={() => setMode('compound')}>Compound (same % every day)</button>
            <label className="gl-inline">Starting balance ({acctCur})<input inputMode="decimal" value={startBal} onChange={e => setStartBal(e.target.value)} placeholder="optional" /></label>
          </div>
          {mode === 'compound' && !(numOr(startBal, 0)! > 0) && <p className="gl-warn">Compounding needs a starting balance; showing the same amount every day.</p>}
          <div className="gl-table-wrap">
            <table className="gl-table">
              <thead><tr><th>Date</th><th className="r">Day target</th>{sched.rows[0].green != null && <><th className="r">If green, make ≥</th><th className="r">If red, lose ≤</th></>}<th className="r">Total</th>{sched.rows[0].balance != null && <th className="r">Balance</th>}</tr></thead>
              <tbody>
                {(showAllDays ? sched.rows : sched.rows.slice(0, 15)).map(r => (
                  <tr key={r.date}>
                    <td className="nowrap">{new Date(r.date + 'T12:00:00Z').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', weekday: 'short', timeZone: 'UTC' })}</td>
                    <td className="r strong">{disp(r.target)}</td>
                    {r.green != null && <><td className="r up">{disp(r.green)}</td><td className="r down">-{disp(r.red!)}</td></>}
                    <td className="r">{disp(r.total)}</td>
                    {r.balance != null && <td className="r strong">{disp(r.balance)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {sched.rows.length > 15 && <button className="gl-chip" onClick={() => setShowAllDays(!showAllDays)}>{showAllDays ? 'Show fewer days' : `Show all ${sched.rows.length} days`}</button>}
          <p className="gl-dim">“If green / if red” use your green-day % and profit factor above: each day you either make at least the green number or keep the loss under the red number, and on average the target is met. Weekends are skipped; market holidays are not.</p>
        </section>
      )}

      {b && ideas && goal > 0 && days >= 1 && (
        <section className="gl-card">
          <h3>Style ideas <span className="gl-dim">{'combinations of target, stop and trades a day, tried against your goal'}</span></h3>
          {!ideas.current && !ideas.ideas.length ? <p className="gl-warn">Need at least one winning and one losing trade on this account (and 10 trades, or a win rate typed under Assumptions) to suggest styles.</p> : (
            <>
              <div className="gl-table-wrap">
                <table className="gl-table">
                  <thead><tr><th>Style</th><th className="r">Target / trade</th><th className="r">Stop / trade</th><th className="r">Trades a day</th><th className="r">Win rate (est.)</th><th className="r">Avg per day</th><th className="r">Worst day</th><th className="r">Reached goal</th></tr></thead>
                  <tbody>
                    {[...(ideas.current ? [ideas.current] : []), ...ideas.ideas].map((x, i) => (
                      <tr key={i} className={x.current ? 'gl-cur' : i === (ideas.current ? 1 : 0) ? 'gl-best' : ''}>
                        <td className="nowrap">{x.current ? 'Your style now' : `Idea ${ideas.current ? i : i + 1}${i === (ideas.current ? 1 : 0) ? ' · best' : ''}`}</td>
                        <td className="r">{disp(x.target)}</td>
                        <td className="r">{disp(x.stop)}</td>
                        <td className="r">{x.tradesPerDay}</td>
                        <td className="r">{pctTxt(x.winRate)}</td>
                        <td className={`r ${x.perDay >= 0 ? 'up' : 'down'}`}>{disp(x.perDay)}</td>
                        <td className="r down">-{disp(x.worstDay)}</td>
                        <td className="r strong">{pctTxt(x.pReach)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="gl-dim">Ideas stay at {ideas.maxTrades} trades a day or fewer (about twice your pace){ideas.maxWorstDay ? <> and a worst day of at most {disp(ideas.maxWorstDay)} ({numOr(as.dailyLossLimit, null) ? 'your daily loss limit' : 'twice your average red day; set a daily loss limit under Assumptions to change it'})</> : null}. Reward:risk stays between 0.2× and 2× of yours, because the win-rate estimate is unreliable far from how you really trade. When two ideas have about the same odds, the one with the smaller worst day ranks first.</p>
              <p className="gl-dim">Targets and stops are in money per trade, scaled from your average win ({disp(b.avgWinMoney ?? 0)}) and loss ({disp(b.avgLossMoney ?? 0)}), after costs. Win rate = the coin-flip chance for that target and stop plus your measured edge, so smaller targets win more often. “Reached goal” = share of 2,000 simulated runs that hit the goal by the date{numOr(as.dailyLossLimit, null) ? ', stopping each day at your daily loss limit' : ''}. Very small targets assume fills as good as your current ones; test them on replay before using them live.</p>
            </>
          )}
        </section>
      )}

      {b && (
        <section className="gl-card">
          <h3>Ways to get there <span className="gl-dim">pick one, adjust it, save the goal</span></h3>
          {!(goal > 0) || days < 1 ? <p className="gl-dim">Enter an amount and a date above to see the plans.</p> : !lotPv ? <p className="gl-warn">Enter the {acctCur} per point under Assumptions.</p> : (
            <div className="gl-plans">
              {rows.map(({ s, e, w, r }) => (
                <div key={s.key} className={`gl-plan${chosen === s.key ? ' on' : ''}`} onClick={() => setChosen(s.key)} role="button" tabIndex={0}
                  onKeyDown={ev => { if (ev.key === 'Enter') setChosen(s.key); }} aria-pressed={chosen === s.key}>
                  <div className="gl-between"><strong>{s.name}</strong><span className={`gl-pill ${r.verdict}`}>{VERDICT[r.verdict]}</span></div>
                  <div className="gl-dim">{s.blurb}</div>
                  <div className="gl-inputs" onClick={ev => ev.stopPropagation()}>
                    <label>Target pts<input inputMode="decimal" value={e.targetPts} onChange={x => setEdit(s.key, e, 'targetPts', x.target.value)} /></label>
                    <label>Stop pts<input inputMode="decimal" value={e.stopPts} onChange={x => setEdit(s.key, e, 'stopPts', x.target.value)} /></label>
                    <label>Trades/day<input inputMode="numeric" value={e.tradesPerDay} onChange={x => setEdit(s.key, e, 'tradesPerDay', x.target.value)} /></label>
                    <label>{base.sizeStep > 1 ? 'Lots' : 'Contracts'}<input inputMode="numeric" value={e.lots} placeholder={r.lots ? String(r.lots) : 'auto'} onChange={x => setEdit(s.key, e, 'lots', x.target.value)} /></label>
                  </div>
                  <dl className="gl-out">
                    <div><dt>Size</dt><dd>{r.lots ?? '—'} {sizeName}{r.lots === 1 ? '' : 's'}{r.capped ? ' (capped by limits)' : ''}</dd></div>
                    <div><dt>Risk per trade</dt><dd>{r.riskPerTrade == null ? '—' : disp(r.riskPerTrade)}</dd></div>
                    <div><dt>Worst day</dt><dd>{r.worstDay == null ? '—' : `-${disp(r.worstDay)}`}</dd></div>
                    <div><dt>Win rate needed</dt><dd>{r.winRateNeeded == null ? '—' : r.winRateNeeded > 1 ? '>100%' : pctTxt(r.winRateNeeded)}</dd></div>
                    <div><dt>Your win rate (est.)</dt><dd>{pctTxt(w)}</dd></div>
                    <div><dt>Reached goal</dt><dd>{pctTxt(r.pReach)}</dd></div>
                    <div><dt>Hit drawdown limit</dt><dd>{as.maxDrawdown ? pctTxt(r.pLimit) : 'no limit set'}</dd></div>
                  </dl>
                  <div className="gl-why">{r.why}</div>
                </div>
              ))}
            </div>
          )}
          <div className="gl-row gl-save">
            <button className="gl-btn primary" disabled={saving || !(goal > 0) || days < 1} onClick={save}>{chosen ? `Save goal with “${rows.find(x => x.s.key === chosen)?.s.name}”` : 'Save goal (no plan picked)'}</button>
            <span className="gl-dim">“Reached goal” = share of 2,000 simulated attempts using your win rate, stopping for the day at the daily loss limit. Estimates from past trades, not a promise. You decide and you trade.</span>
          </div>
        </section>
      )}
    </div>
  );
}

function Stat({ k, v }: { k: string; v: string }) {
  return <div className="gl-stat"><span>{k}</span><strong>{v}</strong></div>;
}
