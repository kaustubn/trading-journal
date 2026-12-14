// Loads trades / notes / debriefs for the discipline tools and runs the pure checks in shared/habits.
import pool from '../db';
import { executionReport } from './executionReports';
import { modeledOriginSql } from '../db/tradeOrigin';
import { genuineDateSql,sessionTimestamp } from '../db/reportEvidence';
import { closingRules, checkEntryRules, RuleSet, RTrade, Window, Violation, disciplineSummary, DayInfo } from '../shared/habits';


/** XP counts from the day the discipline tools shipped; imported history does not earn levels. */
export const XP_START = '2026-11-20';
export async function getRules(accountId: number, db: Pick<typeof pool,'query'>=pool): Promise<RuleSet> {
  const r = await db.query('SELECT * FROM account_rules WHERE account_id = $1', [accountId]);
  const x = r.rows[0];
  if (!x) return {};
  const num = (v: unknown) => (v == null ? null : Number(v));
  return { max_trades_day: num(x.max_trades_day), max_losses_day: num(x.max_losses_day), max_contracts: num(x.max_contracts),
    max_daily_loss: num(x.max_daily_loss), start_time: x.start_time, end_time: x.end_time, respect_news: !!x.respect_news };
}

/** News blackout windows (high-impact USD events) around the given trades, from the account's before/after minutes. */
export async function newsWindows(accountId: number, trades: Pick<RTrade,'utc'>[],db: Pick<typeof pool,'query'>=pool): Promise<Window[]> {
  if (!trades.length) return [];
  const a = await db.query('SELECT news_blackout_before_min AS b, news_blackout_after_min AS a FROM accounts WHERE id = $1', [accountId]);
  const before = Number(a.rows[0]?.b ?? 2), after = Number(a.rows[0]?.a ?? 2);
  const lo = Math.min(...trades.map(t => t.utc)) - 86400000, hi = Math.max(...trades.map(t => t.utc)) + 86400000;
  const ev = await db.query(`SELECT release_utc, title FROM econ_events WHERE impact = 'high' AND currency = 'USD' AND release_utc BETWEEN $1 AND $2`,
    [new Date(lo).toISOString(), new Date(hi).toISOString()]);
  return ev.rows.map(e => { const t = new Date(e.release_utc).getTime(); return { start: t - before * 60000, end: t + after * 60000, title: e.title }; });
}

export async function violations(owner:number,accountId:number,days:number,attempt:number|null=null,asOf:Date=new Date()) {
  const db=await pool.connect();
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const account=(await db.query(`SELECT timezone,day_boundary_hour,
      CASE WHEN NULLIF(btrim(timezone),'') IS NULL THEN NULL ELSE to_char(journal_utc_to_wall($3::timestamptz,timezone) + CASE WHEN day_boundary_hour BETWEEN 1 AND 23 THEN (24-day_boundary_hour)*interval '1 hour' ELSE interval '0' END,'YYYY-MM-DD') END today
      FROM accounts WHERE id=$1 AND user_id=$2`,[accountId,owner,asOf])).rows[0];
    if (!account) throw new Error('Account unavailable');
    const rules=await getRules(accountId,db);
    if (account.today == null) {
      await db.query('COMMIT');
      return {rules,timezoneSource:null, realizedDays:[], list:[], complete:false, today:null};
    }
    const start=new Date(account.today+'T00:00:00Z');start.setUTCDate(start.getUTCDate()-days);
    const cutoff=start.toISOString().slice(0,10);
    const entryResult=await db.query(`SELECT t.id,to_char(${sessionTimestamp},'YYYY-MM-DD') AS day,
      to_char(t.entry_time,'HH24:MI') AS time,journal_wall_to_utc(t.entry_time,a.timezone) AS utc,abs(t.quantity) AS qty
      FROM trades t JOIN accounts a ON a.id=t.account_id WHERE a.id=$1 AND a.user_id=$2
      AND DATE(${sessionTimestamp}) BETWEEN $3::date AND $4::date AND ${genuineDateSql} AND NOT ${modeledOriginSql}
      AND journal_wall_to_utc(t.entry_time,a.timezone)<=$6::timestamptz AND ($5::int IS NULL OR t.attempt_id=$5)`,[accountId,owner,cutoff,account.today,attempt,asOf]);
    const entries=entryResult.rows.map(row=>({id:Number(row.id),day:String(row.day),time:String(row.time),utc:new Date(row.utc).getTime(),qty:Number(row.qty)}));
    const news=rules.respect_news ? await newsWindows(accountId,entries,db) : [];
    const list=checkEntryRules(entries,rules,news);
    let complete=true;
    const realizedDays=new Set<string>();
    if (rules.max_daily_loss || rules.max_losses_day) {
      const report=await executionReport(owner,accountId,attempt,db,'realization-path');
      if (!report.owned) throw new Error('Account or attempt unavailable');
      const times=[...new Set(report.dated.map(row=>row.close_instant!))];
      const daysByTime=new Map<string,string>((await db.query(`SELECT instant,
        to_char(journal_utc_to_wall(instant::timestamptz,$2)+CASE WHEN $3::int BETWEEN 1 AND 23 THEN (24-$3::int)*interval '1 hour' ELSE interval '0' END,'YYYY-MM-DD') AS day
        FROM unnest($1::text[]) AS closes(instant)`,[times,account.timezone,account.day_boundary_hour])).rows.map(row=>[row.instant,row.day]));
      const closes=report.dated.map(row=>({id:row.id,day:daysByTime.get(row.close_instant!)!,at:Date.parse(row.close_instant!),cents:row.net}));
      const finals=new Map<number,number>();
      for (const row of closes) finals.set(row.id,Math.max(finals.get(row.id)??row.at,row.at));
      const observed=closes.filter(row=>row.at<=asOf.getTime()).map(row=>({...row,final:row.at===finals.get(row.id)}));
      for (const row of observed) if(row.day>=cutoff && row.day<=account.today) realizedDays.add(row.day);
      const result=closingRules(entries,observed,rules,report.unallocated.length>0,cutoff,account.today);
      list.push(...result.list.filter(row=>row.day>=cutoff && row.day<=account.today));
      complete=result.complete;
    }
    await db.query('COMMIT');
    return {rules,timezoneSource:null,realizedDays:[...realizedDays],list:list.sort((a,b)=>a.day.localeCompare(b.day)),complete,today:account.today as string};
  } catch (error) {await db.query('ROLLBACK');throw error;} finally {db.release();}
}

export async function score(userId: number, accountId: number,asOf:Date=new Date()) {
  const DAYS = 400;
  const { list,complete,today,realizedDays,timezoneSource } = await violations(userId,accountId,DAYS,null,asOf);
  if (!complete || !today) throw new Error('Discipline score unavailable: incomplete realized evidence');
  const t = await pool.query(
    `SELECT to_char(${sessionTimestamp}, 'YYYY-MM-DD') AS day, count(*)::int AS trades, count(d.trade_id)::int AS debriefed
       FROM trades t JOIN accounts a ON a.id = t.account_id LEFT JOIN trade_debriefs d ON d.trade_id = t.id
      WHERE t.account_id=$1 AND a.user_id=$3 AND NOT ${modeledOriginSql} AND ${genuineDateSql} AND DATE(${sessionTimestamp}) BETWEEN ($4::date-$2::int) AND $4::date AND journal_wall_to_utc(t.entry_time,a.timezone)<=$5::timestamptz
      GROUP BY 1`, [accountId,DAYS,userId,today,asOf]);
  const n = await pool.query(
    `SELECT to_char(note_date, 'YYYY-MM-DD') AS day, (COALESCE(TRIM(plan), '') <> '' OR COALESCE(TRIM(setups), '') <> '' OR COALESCE(TRIM(bias), '') <> '') AS plan,
            COALESCE(TRIM(review), '') <> '' AS review
       FROM daily_notes WHERE user_id = $1 AND note_date BETWEEN ($3::date-$2::int) AND $3::date`, [userId,DAYS,today]);
  const days = new Map<string, DayInfo>();
  const get = (d: string) => { let x = days.get(d); if (!x) days.set(d, (x = { day: d, trades: 0, debriefed: 0, violations: 0, plan: false, review: false })); return x; };
  for (const r of t.rows) { const x = get(r.day); x.trades = r.trades; x.debriefed = r.debriefed; }
  for (const r of n.rows) { const x = get(r.day); x.plan = !!r.plan; x.review = !!r.review; }
  for (const day of realizedDays) get(day).realization=true;
  for (const v of list) get(v.day).violations++;

  return { ...disciplineSummary([...days.values()], today, XP_START), xpFrom: XP_START, timezoneSource, todayDate: today, recentViolations: list.slice(-8).reverse() };
}
