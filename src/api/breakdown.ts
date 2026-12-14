import { Router, Request, Response } from 'express';
import { executionStatistics, groupedTrades, type ProjectedExecution } from '../services/executionReports';
import { reportDimensions, collectGroups } from './reportDimensions';
import { requirePro } from '../middleware/plan';

const router = Router();

// Extract the underlying instrument from a Fyers-style symbol
// "NSE:BANKNIFTY2372746000CE" -> "BANKNIFTY" ; "NSE:RELIANCE-EQ" -> "RELIANCE"
function symbolRoot(sym: string): string {
  let s = sym.replace(/^[A-Z]+:/, '');       // drop exchange prefix
  const m = s.match(/^([A-Za-z]+?)\d/);       // letters before first digit (options/futures)
  if (m) return m[1].toUpperCase();
  s = s.replace(/-(EQ|BE|BZ|GS|SG)$/i, '');   // strip equity series suffix
  return s.toUpperCase();
}

const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

router.get('/breakdown/:account_id', requirePro('Breakdown analytics'), async (req: Request,res: Response) => {
  try {
    const rows = await reportDimensions(req,res);
    if (!rows) return;
    const summary = (items: ProjectedExecution[]) => {
      const s = executionStatistics(items,0);
      return {trades:s.total_trades,wins:s.wins,winRate:s.win_rate === null ? null : parseFloat(s.win_rate),
        pnl:s.total_pnl === null ? null : Number(s.total_pnl)};
    };
    const group = (key: (row: ProjectedExecution) => string | undefined) =>
      [...collectGroups(rows,row => {const value=key(row);return value ? [value] : [];})]
      .map(([name,items])=>({key:name,...summary(items)}));
    const ranked = (key: (row: ProjectedExecution) => string | undefined) =>
      group(key).sort((a,b)=>(b.pnl ?? -Infinity)-(a.pnl ?? -Infinity));
    const tfOrder=['1m','2m','3m','5m','15m','30m','1h','4h','D'];
    res.json({data:{
      symbols:ranked(r=>symbolRoot(r.symbol)),sessions:ranked(r=>r.session),testTypes:ranked(r=>r.test_type),
      dows:group(r=>DOW[new Date(r.trade_date+'T00:00:00Z').getUTCDay()]).sort((a,b)=>DOW.indexOf(a.key)-DOW.indexOf(b.key)),
      hours:group(r=>r.entry_hour == null ? undefined : String(r.entry_hour).padStart(2,'0')+':00')
        .map(r=>({...r,hour:parseInt(r.key)})).sort((a,b)=>a.hour-b.hour),
      timeframes:group(r=>r.timeframe).sort((a,b)=>tfOrder.indexOf(a.key)-tfOrder.indexOf(b.key)),
      tfAligns:group(r=>r.tf_align == null ? undefined : String(r.tf_align)+' aligned').sort((a,b)=>parseInt(a.key)-parseInt(b.key)),
      rrs:ranked(r=>r.planned_rr),taggedCount:groupedTrades(rows.filter(r=>r.session || r.test_type || r.timeframe || r.planned_rr)).length,
      totalTrades:groupedTrades(rows).length,summary:summary(rows)
    }});
  } catch { res.status(500).json({error:'Failed to compute breakdown'}); }
});
export default router;
