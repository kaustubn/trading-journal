import { Router } from 'express';
import { executionReport, executionStatistics, type ProjectedExecution } from '../services/executionReports';

import {periodPerformance} from '../shared/periodPerformance';

const router = Router();
router.get('/test', (_req,res) => { res.json({message:'analytics router is working'}); });

for (const type of ['stats','monthly','daily'] as const) {
  router.get('/'+type+'/:account_id',async (req,res) => {
    const account = Number(req.params.account_id), attempt = req.query.attempt === undefined ? null : Number(req.query.attempt);
    if (!Number.isSafeInteger(account) || account <= 0 || (attempt !== null && (!Number.isSafeInteger(attempt) || attempt <= 0))) {
      res.status(400).json({error:'Invalid account or attempt'}); return;
    }
    try {
      const report = await executionReport(req.userId!,account,attempt,undefined,type==='stats'?'performance':'report');
      if (!report.owned) { res.status(403).json({error:'Account or attempt unavailable'}); return; }
      const {from,to}=req.query;
      const rows=report.dated.filter(row=>(!from || row.trade_date>=String(from)) && (!to || row.trade_date<=String(to)));
      if (type === 'stats') {
        res.json({data:{...executionStatistics(rows,report.unallocated.length),performance:periodPerformance(report.dated,report.unallocated,from?String(from):undefined,to?String(to):undefined)}}); return;
      }
      const periods = new Map<string,ProjectedExecution[]>();
      for (const trade of rows) {
        const period = type === 'monthly' ? trade.trade_date.slice(0,7) : trade.trade_date;
        const list = periods.get(period) ?? []; list.push(trade); periods.set(period,list);
      }
      const data = [...periods.keys()].sort().reverse().slice(0,type==='monthly'?12:30).map(key=>{
        const s = executionStatistics(periods.get(key)!,0);
        return {[type==='monthly'?'month':'date']:key,trades:s.total_trades,wins:s.wins,losses:s.losses,
          win_rate:s.win_rate,pnl:s.total_pnl,currency:s.currency,complete:s.complete};
      });
      res.json({data,unallocated:report.unallocated.length});
    } catch { res.status(500).json({error:'Financial report unavailable'}); }
  });
}
export default router;
