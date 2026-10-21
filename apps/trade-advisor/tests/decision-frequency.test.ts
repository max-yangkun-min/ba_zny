import test from 'node:test';
import assert from 'node:assert/strict';
import {decisionDates,periodStart} from '../server/evaluation/schedule.js';
import {backtestRequest} from '../server/evaluation/service.js';
import {calculateHistoricalPortfolio,type HistoricalInput} from '../server/evaluation/historical.js';
import {DEFAULT_ASSUMPTIONS} from '../shared/v2.js';

test('weekly and monthly decisions use the first trading date, never the first date inside a truncated range',()=>{
  const dates=['2025-09-29','2025-09-30','2025-10-09','2025-10-10','2025-10-13'];
  assert.equal(periodStart('2025-10-09','weekly'),'2025-10-06');
  assert.equal(periodStart('2025-10-09','monthly'),'2025-10-01');
  assert.deepEqual(decisionDates(dates,'2025-09-30','2025-10-13','weekly'),['2025-10-09','2025-10-13']);
  assert.deepEqual(decisionDates(dates,'2025-09-30','2025-10-13','monthly'),['2025-10-09']);
  assert.deepEqual(decisionDates(dates,'2025-09-30','2025-10-13'),dates.slice(1));
  assert.throws(()=>backtestRequest({versionId:'x',start:'2025-09-30',end:'2025-10-13',frequency:'sometimes'}),/频率/);
});

test('weekly research still executes next-day entry and daily hold/fee accounting; missing scheduled decisions fail',()=>{
  const calendar=['2025-09-01','2025-09-02','2025-09-03','2025-09-04','2025-09-05','2025-09-08','2025-09-09'];
  const bars=calendar.map(date=>({date,open:10,close:10,high:11,low:9,volume:1000,limit_up:11,limit_down:9}));
  const scheduled=decisionDates(calendar,calendar[0],calendar.at(-1)!,'weekly');
  const input:HistoricalInput={start:calendar[0],end:calendar.at(-1)!,calendar,frequency:'weekly',assumptions:{...DEFAULT_ASSUMPTIONS,holdDays:2},bars:{'600000.SH':bars},benchmark:bars,actions:{'600000.SH':{verified:true,start:calendar[0],end:calendar.at(-1)!,events:[]}},decisions:scheduled.map((date,i)=>({date,data_cutoff:date,membership_known_at:date+'T00:00:00+08:00',members:['600000.SH'],picks:i?[]:[{code:'600000.SH',action:'buy'}]}))};
  const result=calculateHistoricalPortfolio(input);
  assert.equal(result.curve.length,7);assert.equal(result.orders.find(o=>o.side==='buy'&&o.status==='filled').date,'2025-09-02');
  assert.equal(result.orders.find(o=>o.side==='sell'&&o.status==='filled').date,'2025-09-03');assert(result.fees>0);
  input.decisions.pop();assert.throws(()=>calculateHistoricalPortfolio(input),/缺少原策略/);
  input.decisions.push({date:'2025-09-03',data_cutoff:'2025-09-03',membership_known_at:'2025-09-03T00:00:00+08:00',members:[],picks:[]});
  assert.throws(()=>calculateHistoricalPortfolio(input),/历史决策/);
});
