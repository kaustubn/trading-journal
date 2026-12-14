import type { Request, Response } from 'express';
import { executionReport, executionStatistics, type ProjectedExecution } from '../services/executionReports';

// Use the same owned snapshot for journal dimensions and their realized amounts.
export async function reportDimensions(req: Request, res: Response) {
  const account = Number(req.params.account_id);
  const attempt = req.query.attempt === undefined ? null : Number(req.query.attempt);
  if (!Number.isSafeInteger(account) || account <= 0 || (attempt !== null && (!Number.isSafeInteger(attempt) || attempt <= 0))) {
    res.status(400).json({error:'Invalid account or attempt'}); return null;
  }
  const report = await executionReport(req.userId!,account,attempt,undefined,'dimensions');
  if (!report.owned) { res.status(403).json({error:'Account or attempt unavailable'}); return null; }
  const {from,to} = req.query;
  const matches = (row: typeof report.unallocated[number]) =>
    (['session','test_type','timeframe','tf_align'] as const).every(key =>
      req.query[key] === undefined || (row[key] != null && String(row[key]) === req.query[key]));
  const rows = report.dated.filter(row => matches(row) &&
    (!from || row.trade_date >= String(from)) && (!to || row.trade_date <= String(to)));
  const unallocated = report.unallocated.filter(matches).length;
  const stats = executionStatistics(rows,unallocated);
  if (!stats.complete) {
    res.status(422).json({error:'Realized report unavailable',missing:stats.missing,unallocated}); return null;
  }
  return rows;
}

export function collectGroups(rows: ProjectedExecution[], keys: (row: ProjectedExecution) => string[]) {
  const groups = new Map<string,ProjectedExecution[]>();
  for (const row of rows) for (const key of new Set(keys(row))) {
    const group = groups.get(key);
    if (group) group.push(row); else groups.set(key,[row]);
  }
  return groups;
}
