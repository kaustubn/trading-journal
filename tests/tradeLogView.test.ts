import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tradeLogView, tradeLogCsv } from '../src/shared/tradeLog';

const rows = Object.freeze([
  {id: 3, entry_time: '2025-02-01', symbol: 'MNQ', pnl: -1, entry_price: 10, exit_price: 11, tags: ['Short'], grade: 'A', setup_tag: 'Å', session: 'London', test_type: 'Range', timeframe: '5m', notes: '"quoted", note'},
  {id: 2, entry_time: '2025-02-01', symbol: 'NQ', pnl: 0, tags: ['Long'], setup_tag: 'Z'},
  {id: 1, entry_time: null, symbol: 'NQ', pnl: null, tags: []},
]);
test('complete scope, stable ties, locale order, financial cells and filters', () => {
  const view = tradeLogView(rows, '', {}, 'entry_time', -1);
  assert.deepEqual(view.ordered.map(t => t.id), [3,2,1]);
  assert.deepEqual(view.totals, {n:3,pnl:-1,missing:1,recordedTotal:null,wins:0,winRate:null});
  const filters = {grade:'A', setup_tag:'Å', session:'London', result:'loss', test_type:'Range', timeframe:'5m'};
  assert.deepEqual(tradeLogView(rows, 'short', filters, 'pnl', 1).ordered.map(t => t.id), [3]);
  assert.deepEqual(tradeLogView(rows, '', {}, 'setup_tag', 1, 'sv').ordered.map(t => t.id), [2,3,1]);
  assert.deepEqual(tradeLogView(rows, '', {}, 'pnl', -1).ordered.map(t => t.id), [2,3,1]);
  assert.deepEqual(rows.map(t => t.id), [3,2,1]);
  const lines = tradeLogCsv(view.ordered).split('\n');
  assert.equal(lines.length, 4);
  assert.match(lines[1], /"""quoted"", note"$/);
  assert.equal(lines[2].split(',')[5], '"0"');
  assert.equal(lines[3].split(',')[5], '""');
});

test('recorded money separates missing, zero and exact totals without changing raw exports',()=>{
  const totals=(amounts:unknown[])=>tradeLogView(amounts.map(pnl=>({pnl})), '',{},'entry_time',-1).totals;
  assert.equal(totals([null]).pnl,null);
  assert.equal(totals([null]).recordedTotal,null);
  assert.equal(totals([0]).recordedTotal,0);
  assert.equal(totals([0]).winRate,0);
  assert.equal(totals([0.10,0.20]).recordedTotal,0.30);
  assert.equal(totals([null,0]).winRate,null);
});


test('CSV retains zero, missing values, embedded quotes and line breaks for every row', () => {
  const row = {symbol: 'NQ', pnl: 0, tags: ['A','B'], notes: 'one\n"two", three'};
  const header = 'Date / Time,Pair,Qty,Entry,Exit,P&L,Setup,Grade,Session,Entry type,TF,Align,R:R,Tags,Notes';
  const expected = ['""','"NQ"','""','""','""','"0"','""','""','""','""','""','""','""','"A; B"','"one\n""two"", three"'].join(',');
  assert.equal(tradeLogCsv([]), header);
  assert.equal(tradeLogCsv(Array(513).fill(row)), [header,...Array(513).fill(expected)].join('\n'));
});
