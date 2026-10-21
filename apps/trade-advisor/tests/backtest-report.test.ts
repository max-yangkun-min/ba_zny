import test from 'node:test';
import assert from 'node:assert/strict';
import {backtestReport} from '../shared/backtest-report';
import type {BacktestJob} from '../shared/evaluation';
const job=(result:any)=>({result}) as BacktestJob;
test('cash-only benchmark outperformance is explained without inventing trades or claiming stock-picking skill',()=>{
  const view=backtestReport(job({return_pct:0,benchmark_return_pct:-1.12,excess_return_pct:1.12,orders:[],curve:[{date:'2025-01-01',nav:1,benchmark:1,cash:100,holding_value:0,receivables:0,positions:[]},{date:'2025-01-02',nav:1,benchmark:0.9888,cash:100,holding_value:0,receivables:0,positions:[]}]}));
  assert.equal(view.allCash,true);assert.equal(view.orders.length,0);assert.match(view.conclusions.join(' '),/不能据此归因为选股能力/);assert.equal(view.curve[0].dailyPct,null);assert(Math.abs(view.curve[1].excessPct!-1.12)<1e-8);
});
test('charts derive drawdown, daily changes and balances from saved values and preserve missing evidence',()=>{
  const v=backtestReport(job({curve:[{date:'a',nav:1.1,benchmark:1,cash:80,holding_value:30,receivables:0,positions:[{code:'600000.SH'}]},{date:'b',nav:0.99,benchmark:1.02,cash:79,holding_value:20,positions:[{}]},{date:'c',benchmark:1.01}],orders:[{side:'buy',status:'filled'},{side:'sell',status:'unfilled',reason:'停牌'}]}));
  assert.equal(v.allCash,false);assert(Math.abs(v.curve[1].drawdown!+10)<1e-8);assert(Math.abs(v.curve[1].dailyPct!+10)<1e-8);assert.equal(v.curve[2].nav,null);assert.equal(v.curve[1].receivables,null);assert.equal(v.unfilled.length,1);assert(v.issues.some(s=>s.includes('断点')));
});
test('missing curves and inconsistent summaries are disclosed rather than repaired with fabricated values',()=>{
  assert(backtestReport(job({})).issues.some(s=>s.includes('不能补画')));
  const v=backtestReport(job({return_pct:99,curve:[{date:'a',nav:1,benchmark:1}]}));assert(v.issues.some(s=>s.includes('不一致')));assert.equal(v.curve[0].returnPct,0);
});


test('line chart zoom preserves small net value changes while bars retain a zero baseline',async()=>{
 const {chartBounds}=await import('../shared/chart');const line=chartBounds([1,0.9888],false)!;assert(line.low>0.98&&line.high>1);const constant=chartBounds([1,1],false)!;assert(constant.low<1&&constant.high>1);assert.equal(chartBounds([-2,-1],true)!.high,0);assert.equal(chartBounds([],false),null);
});
