import test from 'node:test';import assert from 'node:assert/strict';
import {calculateHistoricalPortfolio,type HistoricalInput} from '../server/v2-backtest.js';
import {DEFAULT_ASSUMPTIONS} from '../shared/v2.js';
function fixture():HistoricalInput{
 const calendar=['2026-09-01','2026-09-02','2026-09-03','2026-09-04'];
 const bars=calendar.map((date,i)=>({date,open:10,close:10+i,high:14,low:9,volume:1000,limit_up:20,limit_down:5}));
 return {start:calendar[0],end:calendar.at(-1)!,calendar,assumptions:{...DEFAULT_ASSUMPTIONS,holdDays:2,position:60},decisions:calendar.map((date,i)=>({date,data_cutoff:date,membership_known_at:date+'T00:00:00+08:00',members:['600000.SH','600001.SH'],picks:i===0?[{code:'600000.SH',action:'buy'},{code:'600000.SH',action:'buy'},{code:'600001.SH',action:'buy'}]:[]})),bars:{'600000.SH':bars.map(b=>({...b})),'600001.SH':bars.map(b=>({...b}))},actions:{'600000.SH':{verified:true,start:calendar[0],end:calendar.at(-1)!,events:[]},'600001.SH':{verified:true,start:calendar[0],end:calendar.at(-1)!,events:[]}},benchmark:bars.map(b=>({...b}))};
}
test('Historical accounting preserves cash, charges both sides, skips duplicate and unfunded orders',()=>{
 const result=calculateHistoricalPortfolio(fixture()),half=0.001,units=0.6/(10*(1+half)),expected=0.4+units*12*(1-half);
 assert(Math.abs(result.nav-expected)<1e-12);assert.equal(result.orders.filter(o=>o.status==='filled').length,2);
 assert.equal(result.curve[0].nav,1);assert.equal(result.positions.length,0);assert.equal(result.closed_positions,1);
 assert.equal(result.orders.find(o=>o.reason==='可用现金不足')?.code,'600001');assert(result.orders.some(o=>o.reason==='同一标的不重复开仓'));
 assert.equal(result.curve.at(-1)!.benchmark,1.3);assert(result.fees>0);assert.equal(result.sharpe_risk_free_rate,0);
});
test('Historical decisions reject future membership/data, missing decisions and unverified actions',()=>{
 let f=fixture();f.decisions[0].data_cutoff='2026-09-02';assert.throws(()=>calculateHistoricalPortfolio(f),/未来信息/);
 f=fixture();f.decisions[0].membership_known_at='2026-09-02T00:00:00+08:00';assert.throws(()=>calculateHistoricalPortfolio(f),/未来信息/);
 f=fixture();f.decisions.pop();assert.throws(()=>calculateHistoricalPortfolio(f),/缺少原策略/);
 f=fixture();f.actions['600000.SH'].verified=false;assert.throws(()=>calculateHistoricalPortfolio(f),/公司行动覆盖不足/);
 f=fixture();f.actions['600000.SH'].events=[{date:'2026-09-02'}];assert.throws(()=>calculateHistoricalPortfolio(f),/公司行动/);
 f=fixture();f.decisions[0].picks[0].code='600099.SH';assert.throws(()=>calculateHistoricalPortfolio(f),/当时行业范围/);
 f=fixture();f.benchmark.pop();assert.throws(()=>calculateHistoricalPortfolio(f),/基准/);
});
test('Missing historical price limits cannot assume entry; blocked exits preserve holdings and evidence',()=>{
 let f=fixture();delete f.bars['600000.SH'][1].limit_up;const unavailable=calculateHistoricalPortfolio(f);assert(unavailable.orders.some(o=>o.reason==='历史涨跌停价格未核验'));
 f=fixture();f.bars['600000.SH'][2].volume=0;const r=calculateHistoricalPortfolio(f);assert.equal(r.positions.length,1);assert.equal(r.closed_positions,0);assert.equal(r.cash,0.4);assert(r.limitations.some(s=>s.includes('约定退出失败')));
 f=fixture();f.bars['600000.SH'].splice(2,1);assert(calculateHistoricalPortfolio(f).limitations.some(s=>s.includes('缺少价格')));
});
