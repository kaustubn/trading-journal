import { PoolClient } from 'pg';
import { periodPerformance } from '../shared/periodPerformance';
import { executionReport, groupedTrades } from './executionReports';
import { getPropStatus } from './propStatus';

export const weekEnding = (day: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const end = new Date(day + 'T00:00:00Z');
  if (!Number.isFinite(end.getTime()) || end.toISOString().slice(0, 10) !== day) return null;
  return {from: new Date(end.getTime() - 6 * 86400000).toISOString().slice(0, 10), to: day};
};

export async function readCoachWeek(db: PoolClient, owner: number, account: number, attempt: number | null,
    range: {from:string; to:string}, selected: number | null, offset: number) {
  // Admit only bounded, complete account histories in this snapshot. A truncated history
  // cannot establish lifetime net, prior equity peaks or the cost of a partial close.
  const admission = await db.query(`SELECT a.timezone, (SELECT count(*) FROM
    (SELECT 1 FROM trades WHERE account_id=a.id LIMIT 2001) sample) AS n
    FROM accounts a WHERE a.id=$1 AND a.user_id=$2 AND ($3::int IS NULL OR EXISTS
    (SELECT 1 FROM account_attempts p WHERE p.id=$3 AND p.account_id=a.id))`,[account,owner,attempt]);
  if (!admission.rowCount) return null;
  if (Number(admission.rows[0].n)>2000) return {unavailable:'This account exceeds the 2,000-trade local coaching limit. Full history remains in Reports.'};
  const report = await executionReport(owner,account,attempt,db,'performance');
  if (!report.owned) return null;
  const inWeek=report.dated.filter(r=>r.trade_date>=range.from && r.trade_date<=range.to);
  const trades=groupedTrades(inWeek).reverse();
  if (selected!==null) {
    const t=trades.find(row=>row.id===selected);
    if (!t) return null;
    const meta=await db.query(`SELECT left(t.notes,512) AS note,d.followed_plan,left(d.lesson,512) AS lesson
      FROM trades t JOIN accounts a ON a.id=t.account_id
      LEFT JOIN trade_debriefs d ON d.trade_id=t.id AND d.user_id=a.user_id
      WHERE a.user_id=$1 AND a.id=$2 AND t.id=$3`,[owner,account,selected]);
    if (!meta.rowCount) return null;
    const basis=periodPerformance(report.dated.filter(r=>r.id===selected),report.unallocated.filter(r=>r.id===selected),range.from,range.to);
    return {trade:{id:t.id, session:t.trade_date, currency:basis.currency, cash:basis.cash.net,
      outcome:basis.closed.net, completed:basis.closed.population===1, ...meta.rows[0]}};
  }
  const basis=periodPerformance(report.dated,report.unallocated,range.from,range.to);
  const uncertain=new Set(report.unallocated.map(t=>t.id));
  const groups=new Map<string,{sessions:Map<string,number>; count:number}>();
  for (const trade of trades) {
    if (!trade.finalDay || trade.finalDay<range.from || trade.finalDay>range.to || uncertain.has(trade.id)) continue;
    const labels=new Set((trade.tags??[]).filter(s=>typeof s==='string' && s.length<=80 && /^rule break(?:$|:\s*\S)/i.test(s)).map(s=>s.trim().toLowerCase()));
    for (const label of labels) {
      const group=groups.get(label)??{sessions:new Map<string,number>(),count:0};
      if (!group.sessions.has(trade.finalDay)) group.sessions.set(trade.finalDay,trade.id);
      group.count++;groups.set(label,group);
    }
  }
  const recurring=[...groups].filter(([,g])=>g.count>=3 && g.sessions.size>=3)
    .sort(([a],[b])=>a.localeCompare(b)).map(([label,g])=>({label,count:g.count,sessions:g.sessions.size,examples:[...g.sessions.values()].slice(0,3)}));
  // Evidence counts cover all admitted trades. Only page the list after computing totals.
  const standing=await getPropStatus(account,owner,attempt??undefined,new Date(),db);
  const today=standing && {
    asOf:standing.asOf, attemptId:standing.attemptId, firmToday:standing.firmToday, currency:standing.currency,
    ruleVersion:standing.ruleVersion, currentRuleApplicable:standing.currentRuleApplicable,
    dailyState:standing.dailyState, drawdownState:standing.drawdownState, historicalBreachDay:standing.historicalBreachDay,
    drawdownHeadroom:standing.drawdownHeadroom, dailyHeadroom:standing.dailyHeadroom,
    consistencyPct:standing.consistencyPct, unallocated:standing.unallocated
  };
  return {range, currency:basis.currency,cash:basis.cash,closed:basis.closed,recurring:recurring.slice(0,20),
    recurringCount:recurring.length, timezone:admission.rows[0].timezone, today,
    trades:trades.slice(offset,offset+20).map(t=>({id:t.id,session:t.trade_date})),tradeCount:trades.length};
}
