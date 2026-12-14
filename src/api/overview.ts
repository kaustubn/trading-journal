import { Router, Request, Response } from 'express';
import { pointValue } from '../utils/pointValue';
import pool from '../db';
import { executionReport, executionStatistics, groupedTrades } from '../services/executionReports';
import { reportMoney } from '../shared/dailyReports';

import {periodPerformance} from '../shared/periodPerformance';

const router = Router();
const withheldGrade = {score: null, scoreUnavailableReason: 'Performance grade awaits independent Statistics approval.'};

// GET /api/overview/:account_id[?from=YYYY-MM-DD&to=YYYY-MM-DD]
router.get('/overview/:account_id', async (req: Request, res: Response) => {
  try {
    const account_id = parseInt(String(req.params.account_id));
    const user_id = req.userId;
    const { from, to, attempt } = req.query;

    const own = await pool.query('SELECT id, cost_per_trade FROM accounts WHERE id = $1 AND user_id = $2', [account_id, user_id]);
    if (own.rows.length === 0) return res.status(403).json({ error: 'Account not found' });
    const costPerTrade = own.rows[0].cost_per_trade == null ? null : Number(own.rows[0].cost_per_trade);

    const selected = attempt === undefined ? null : Number(attempt);
    if (selected !== null && (!Number.isSafeInteger(selected) || selected <= 0)) return res.status(400).json({error:'Invalid attempt'});
    const report = await executionReport(user_id!,account_id,selected,undefined,req.query.format==='csv'?'report':'performance');
    if (!report.owned) return res.status(403).json({error:'Account or attempt unavailable'});
    const trades = report.dated.filter(row => (!from || row.trade_date >= String(from)) && (!to || row.trade_date <= String(to)));
    if (req.query.format === 'csv') {
      const csv = ['account_id,trade_id,closing_session,currency,gross_realized,net_realized,status'];
      const amount = (value: bigint | null) => value === null ? '' : reportMoney(value,0)?.toFixed(2) ?? '';
      const unit = (currency: string | null) => /^[A-Z]{3}$/.test(currency ?? '') ? currency : '';
      for (const row of groupedTrades(trades,true)) {
        csv.push([row.account_id,row.id,row.trade_date,unit(row.currency),amount(row.gross),amount(row.net),'dated'].join(','));
      }
      for (const row of report.unallocated) csv.push([row.account_id,row.id,'',unit(row.currency),'','','unallocated'].join(','));
      return res.attachment('realized-report.csv').type('text/csv').send(csv.join('\r\n')+'\r\n');
    }
    const performance=periodPerformance(report.dated,report.unallocated,from?String(from):undefined,to?String(to):undefined);
    const stats=executionStatistics(trades,report.unallocated.length);
    const missing = trades.filter(row => row.net === null).length;
    const sum = (basis: 'net'|'gross') => reportMoney(trades.reduce((n,t)=>n+(t[basis] ?? 0n),0n),
      report.unallocated.length + trades.filter(t=>t[basis]===null).length);
    const netTotal=sum('net'), grossTotal=sum('gross');
    const grossMagnitude=trades.reduce((n,row)=>n+(row.net!==null && row.net<0n ? -row.net : row.net??0n),0n);
    if (netTotal === null || reportMoney(grossMagnitude,0)===null) return res.json({data:{performance,...withheldGrade,hasData:false,currency:stats.currency,incomplete:true,totalTrades:groupedTrades(trades).length,
      missing,unallocated:report.unallocated.length,grossPnl:grossTotal,netPnl:null,netAfterCharges:null,costPerTrade}});
    const rows=groupedTrades(trades).map(row=>({...row,d:row.trade_date,pnl:reportMoney(row.net!,0)!}));
    const n=rows.length;
    if (!n) return res.json({data:{performance,...withheldGrade,hasData:false,totalTrades:0}});
    let wins = 0, losses = 0, winningCents = 0n, losingCents = 0n;
    let largestWin = 0, largestLoss = 0;
    let rSum = 0, rCount = 0;
    const dayMap = new Map<string, number>();

    const centsByDay = new Map<string,bigint>();
    for (const trade of trades) centsByDay.set(trade.trade_date,(centsByDay.get(trade.trade_date) ?? 0n) + trade.net!);
    for (const [day,cents] of centsByDay) dayMap.set(day,reportMoney(cents,0)!);
    for (const row of rows) {
      const pnl = Number(row.pnl);

      if (pnl > 0) { wins++; winningCents += row.net!; if (pnl > largestWin) largestWin = pnl; }
      else if (pnl < 0) { losses++; losingCents -= row.net!; if (pnl < largestLoss) largestLoss = pnl; }

      if (row.stop_loss != null && row.entry_price != null && row.quantity && row.currency === 'USD' && row.delivery_contract) {
        const risk = Math.abs(Number(row.entry_price) - Number(row.stop_loss)) * Number(row.quantity) * pointValue(row.symbol || '');
        if (risk > 0) { rSum += pnl / risk; rCount++; }
      }
    }

    const grossProfit=reportMoney(winningCents,0)!,grossLoss=reportMoney(losingCents,0)!;
    const winRate = (wins / n) * 100;
    const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? Infinity : NaN);
    const expectancy = stats.avg_pnl;
    const avgR = rCount > 0 ? rSum / rCount : null;

    // Equity curve (cumulative by day)
    const days = Array.from(dayMap.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    let cum=0n,peak=0n,drawdown=0n;
    const equityCurve=days.map(([date,pnl])=>{
      cum+=centsByDay.get(date)!;
      if (cum>peak) peak=cum;
      if (peak-cum>drawdown) drawdown=peak-cum;
      return {date,pnl,cumulative:reportMoney(cum,0)!};
    });
    const maxDD=reportMoney(drawdown,0)!;

    // Best / worst day
    let bestDay = { date: '', pnl: -Infinity }, worstDay = { date: '', pnl: Infinity };
    for (const [date, pnl] of dayMap) {
      if (pnl > bestDay.pnl) bestDay = { date, pnl };
      if (pnl < worstDay.pnl) worstDay = { date, pnl };
    }

    // Current streak (consecutive winning or losing trades from the end)
    let streak = 0, streakType: 'win' | 'loss' | null = null;
    for (let i = rows.length - 1; i >= 0; i--) {
      const pnl = Number(rows[i].pnl);
      if (pnl === 0) continue;
      const t = pnl > 0 ? 'win' : 'loss';
      if (streakType === null) { streakType = t; streak = 1; }
      else if (t === streakType) streak++;
      else break;
    }

    const winningDays = equityCurve.filter(d => d.pnl > 0).length;
    const losingDays = equityCurve.filter(d => d.pnl < 0).length;

    res.json({
      data: {
        performance,hasData: true,
        currency:stats.currency,
        ...withheldGrade,
        totalTrades: n,
        wins, losses,
        winRate: Number(winRate.toFixed(1)),
        grossPnl: grossTotal,
        costPerTrade,
        charges: grossTotal === null ? null : reportMoney(trades.reduce((n,row)=>n+row.gross!-row.net!,0n),0),
        netAfterCharges: netTotal,
        netPnl: netTotal,
        grossProfit: Number(grossProfit.toFixed(2)),
        grossLoss: Number(grossLoss.toFixed(2)),
        profitFactor: Number.isFinite(profitFactor) ? Number(profitFactor.toFixed(2)) : null,
        profitFactorInfinite: profitFactor === Infinity,
        avgWin: stats.avg_win === null ? null : Number(stats.avg_win),
        avgLoss: stats.avg_loss === null ? null : Number(stats.avg_loss),
        expectancy: expectancy === null ? null : Number(expectancy),
        avgR: avgR !== null ? Number(avgR.toFixed(2)) : null,
        largestWin: wins ? largestWin : null,
        largestLoss: losses ? largestLoss : null,
        bestDay, worstDay,
        maxDrawdown: Number(maxDD.toFixed(2)),
        streak, streakType,
        tradingDays: days.length,
        winningDays, losingDays,
        equityCurve,
      },
    });
  } catch (error: any) {
    console.error('Overview error:', error);
    res.status(500).json({ error: 'Failed to compute overview' });
  }
});

export default router;
