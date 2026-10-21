import test from 'node:test';
import assert from 'node:assert/strict';
import {createPortfolio,stepPortfolio,restrictedUnits,type PortfolioDay,type PortfolioState,type CorporateAction} from '../server/evaluation/portfolio.js';
const code='600000.SH';
const initial=()=>createPortfolio({initialCapital:100000,position:50,cost:0.2,holdDays:5,entry:'open'});
const input=(date:string,signals:PortfolioDay['signals']=[],price=10):PortfolioDay=>({date,signals,bars:{[code]:{date,open:price,close:price,high:price+1,low:price-1,volume:1000,limit_up:price*1.1,limit_down:price*0.9}}});
function opened(policy={}){let state=createPortfolio({...initial().policy,...policy});state=stepPortfolio(state,input('2026-09-01',[{code,action:'buy'}])).state;return stepPortfolio(state,input('2026-09-02')).state;}
const close=(actual:number,expected:number)=>assert(Math.abs(actual-expected)<1e-7,`${actual} != ${expected}`);

test('weights use initial capital, costs split across sides, close signals execute next open',()=>{
 const state=opened();close(state.cash,50000);const units=50000/(10*1.001);close(state.positions[code].units,units);
 const day3=stepPortfolio(state,input('2026-09-03',[{code,action:'sell'}],12));assert.equal(day3.result.orders.length,0);
 const day4=stepPortfolio(day3.state,input('2026-09-04',[],11));assert.equal(day4.result.orders[0].reference,'open');close(day4.state.cash,50000+units*11*0.999);assert.equal(Object.keys(day4.state.positions).length,0);
});
test('hold one respects T+1 and retries at next open; five means fifth session close',()=>{
 let state=opened({holdDays:1});assert.equal(state.lastResult?.orders.at(-1)?.reason,'T+1限制，买入当日不能卖出');assert(state.positions[code].exit_pending);
 let r=stepPortfolio(state,input('2026-09-03'));assert.equal(r.result.orders[0].reference,'open');assert.equal(r.result.orders[0].status,'filled');
 state=opened();for(const date of ['2026-09-03','2026-09-04','2026-09-07'])state=stepPortfolio(state,input(date)).state;
 r=stepPortfolio(state,input('2026-09-08'));assert.equal(r.result.orders[0].side,'sell');assert.equal(r.result.orders[0].reference,'close');
});
test('historical limits are supplied, blocked exits retry and known suspensions retain marked value',()=>{
 let state=opened({holdDays:2});const blocked=input('2026-09-03');blocked.bars[code].close=9;blocked.bars[code].limit_down=9;
 const r=stepPortfolio(state,blocked);assert.equal(r.result.orders[0].reason,'参考价达到跌停价');
 const suspended:PortfolioDay={date:'2026-09-04',signals:[],bars:{},statuses:{[code]:{verified:true,suspended:true}}};state=stepPortfolio(r.state,suspended).state;assert.match(state.lastResult!.limitations[0],/已核验停牌/);
 const sold=stepPortfolio(state,input('2026-09-07'));assert.equal(sold.result.orders[0].reference,'open');assert.equal(sold.result.orders[0].status,'filled');
 assert.throws(()=>stepPortfolio(opened(),{date:'2026-09-03',signals:[],bars:{}}),/持仓估值缺价/);
});
test('dividend is receivable until paid even after sale; split conserves cost and rights do not subscribe',()=>{
 let state=opened();const units=state.positions[code].units;
 const action:CorporateAction={id:'div1',code,type:'cash_dividend',exDate:'2026-09-03',recordDate:'2026-09-02',payDate:'2026-09-07',cashPerShare:1,verified:true,evidence:'sha256:source',availableAt:'2026-09-01T00:00:00+08:00'};
 const d=input('2026-09-03',[{code,action:'sell'}],9);d.actions=[action];let r=stepPortfolio(state,d);state=r.state;close(r.result.receivables,units);close(state.cash,50000);close(r.result.nav,50000+units*10);
 const d4=input('2026-09-04',[],4.5);d4.actions=[{...action,id:'split1',type:'split',exDate:'2026-09-04',ratio:2},{...action,id:'rights1',type:'rights',exDate:'2026-09-04'}];r=stepPortfolio(state,d4);state=r.state;assert.equal(Object.keys(state.positions).length,0);close(state.cash,50000+units*9*0.999);assert.equal(r.result.events.filter(e=>e.type==='rights_ignored').length,1);
 r=stepPortfolio(state,input('2026-09-07'));close(r.state.cash,state.cash+units);assert.equal(r.result.receivables,0);
});
test('split changes units and unit cost without inventing cash; unknown actions fail atomically',()=>{
 const state=opened(),before=JSON.stringify(state),d=input('2026-09-03',[],5);d.actions=[{id:'split',code,type:'split',exDate:d.date,ratio:2,verified:true,evidence:'source',availableAt:'2026-09-01T00:00:00+08:00'}];
 const r=stepPortfolio(state,d);close(r.state.positions[code].units,state.positions[code].units*2);close(r.state.positions[code].cost,50000);close(r.result.nav,state.lastResult!.nav);assert.equal(JSON.stringify(state),before);
 d.actions=[{...d.actions[0],type:'merger'} as unknown as CorporateAction];assert.throws(()=>stepPortfolio(state,d),/公司行动/);assert.equal(JSON.stringify(state),before);
});
test('same-date replay after JSON recovery is idempotent; conflicting replay cannot replace history',()=>{
 const state=opened(),d=input('2026-09-03');const first=stepPortfolio(state,d),restored:PortfolioState=JSON.parse(JSON.stringify(first.state));const again=stepPortfolio(restored,d);assert(again.replayed);assert.deepEqual(again.state,first.state);assert.deepEqual(again.result,first.result);
 assert.throws(()=>stepPortfolio(restored,input(d.date,[],11)),/输入发生变化/);
});
test('slippage uses bps and cannot fabricate fills beyond limits or daily range; equal-price non-limit day can fill',()=>{
 let state=opened({slippage:undefined,slippageBps:10});close(state.positions[code].last_price,10);close(state.positions[code].units,50000/(10.01*1.001));
 const previous=stepPortfolio(initial(),input('2026-09-01',[{code,action:'buy'}])).state,d=input('2026-09-02');d.bars[code].high=10;d.bars[code].low=10;
 assert.equal(stepPortfolio(previous,d).result.orders[0].status,'filled');
 d.bars[code].limit_up=10;assert.equal(stepPortfolio(previous,d).result.orders[0].reason,'参考价达到涨停价');
});
test('duplicate and unaffordable buys preserve ranked order without leverage',()=>{
 const other='600001.SH',third='600002.SH';let state=createPortfolio({...initial().policy,position:60});state=stepPortfolio(state,input('2026-09-01',[{code,action:'buy'},{code,action:'buy'},{code:other,action:'buy'},{code:third,action:'observe'}])).state;
 const d=input('2026-09-02');d.bars[other]={...d.bars[code]};const r=stepPortfolio(state,d);assert.deepEqual(r.result.orders.map(o=>o.status),['filled','unfilled','unfilled']);assert.equal(r.result.orders[1].reason,'同一标的不重复开仓');assert.equal(r.result.orders[2].reason,'可用现金不足');close(r.state.cash,40000);
});
test('future or unverified company actions cannot mutate the ledger',()=>{
 const state=opened(),d=input('2026-09-03');d.actions=[{id:'late',code,type:'split',ratio:2,verified:true,evidence:'source',exDate:d.date,availableAt:'2026-09-03T15:00:00+08:00'}];assert.throws(()=>stepPortfolio(state,d),/可得日期未核验/);
 d.actions[0].availableAt='2026-09-01T00:00:00Z';d.actions[0].verified=false as true;assert.throws(()=>stepPortfolio(state,d),/未核验/);
});

const bonus=(overrides:Partial<CorporateAction>={}):CorporateAction=>({id:'bonus-fixture',code,type:'bonus',exDate:'2026-09-03',recordDate:'2026-09-02',sharesAvailableDate:'2026-09-07',ratio:2,verified:true,evidence:'synthetic-boundary-only',availableAt:'2026-09-01T00:00:00+08:00',...overrides});
test('bonus shares enter equity at ex-date but cannot fill whole-position exits until available',()=>{
 let state=opened({holdDays:2});const units=state.positions[code].units,cost=state.positions[code].cost,nav=state.lastResult!.nav;
 const ex=input('2026-09-03',[],5);ex.actions=[bonus()];let r=stepPortfolio(state,ex);state=r.state;
 close(state.positions[code].units,units*2);close(restrictedUnits(state.positions[code]),units);close(state.positions[code].cost,cost);close(r.result.nav,nav);
 assert.equal(r.result.orders[0].status,'unfilled');assert.match(r.result.orders[0].reason!,/送转股份/);assert.equal(state.positions[code].exit_pending,true);
 state=stepPortfolio(state,input('2026-09-04',[],5)).state;assert.equal(state.lastResult!.orders[0].status,'unfilled');
 r=stepPortfolio(state,input('2026-09-07',[],6));assert.equal(r.result.orders[0].status,'filled');assert.equal(r.result.orders[0].reference,'open');close(r.state.cash,50000+units*2*6*0.999);
 assert.equal(r.result.events[0].type,'bonus_available');close(r.result.events[0].shares!,units);assert.equal(r.result.events[0].amount,undefined);
});

test('bonus requires explicit dates; missing or nonadjacent registration evidence fails atomically',()=>{
 const state=opened(),before=JSON.stringify(state);
 for(const changes of [{sharesAvailableDate:undefined},{recordDate:undefined},{recordDate:'2026-09-01'},{sharesAvailableDate:'2026-09-02'},{ratio:1},{availableAt:'2026-09-01'}]){
  const day=input('2026-09-03',[],5);day.actions=[bonus(changes)];assert.throws(()=>stepPortfolio(state,day));assert.equal(JSON.stringify(state),before);
 }
});

test('same-day available bonus permits exit; ex-date new buyers receive no past entitlement',()=>{
 let state=opened({holdDays:2});const units=state.positions[code].units,day=input('2026-09-03',[],5);day.actions=[bonus({sharesAvailableDate:'2026-09-03'})];
 const result=stepPortfolio(state,day);assert.equal(result.result.orders[0].status,'filled');close(result.result.orders[0].units!,units*2);
 state=stepPortfolio(initial(),input('2026-09-02',[{code,action:'buy'}])).state;
 const bought=stepPortfolio(state,day);close(bought.state.positions[code].units,50000/(5*1.001));close(restrictedUnits(bought.state.positions[code]),0);
});

test('overlapping distributions require registration proof; pure splits rescale locked units',()=>{
 let state=opened({holdDays:120});const units=state.positions[code].units;
 const one=input('2026-09-03',[],5);one.actions=[bonus()];state=stepPortfolio(state,one).state;
 const before=JSON.stringify(state),two=input('2026-09-04',[],10/3);two.actions=[bonus({id:'bonus-second',exDate:two.date,recordDate:'2026-09-03',ratio:1.5,sharesAvailableDate:'2026-09-08'})];assert.throws(()=>stepPortfolio(state,two),/合资格股数/);assert.equal(JSON.stringify(state),before);
 two.actions=[{...two.actions[0],type:'cash_dividend',cashPerShare:1,payDate:two.date}];assert.throws(()=>stepPortfolio(state,two),/合资格股数/);
 const split=input('2026-09-04',[],2.5);split.actions=[{id:'split-later',code,type:'split',exDate:split.date,ratio:2,verified:true,evidence:'fixture',availableAt:'2026-09-01T00:00:00+08:00'}];state=stepPortfolio(state,split).state;
 close(state.positions[code].units,units*4);close(restrictedUnits(state.positions[code]),units*2);
 const release=input('2026-09-07',[],2.5);release.actions=[bonus({id:'release-dividend',type:'cash_dividend',exDate:release.date,recordDate:'2026-09-04',cashPerShare:1,payDate:release.date})];assert.throws(()=>stepPortfolio(state,release),/合资格股数/);
 release.actions=[];state=stepPortfolio(state,release).state;close(restrictedUnits(state.positions[code]),0);
});

test('cash distribution requires the recorded prior-session holdings, never an inferred date',()=>{
 const state=opened(),before=JSON.stringify(state),day=input('2026-09-03');
 for(const recordDate of [undefined,'2026-09-01','2026-09-03']){
  day.actions=[bonus({type:'cash_dividend',cashPerShare:1,payDate:day.date,recordDate})];assert.throws(()=>stepPortfolio(state,day),/登记日/);assert.equal(JSON.stringify(state),before);
 }
});

test('bonus checkpoint survives JSON recovery, rejects corrupt locks and duplicate same-day grants',()=>{
 const prior=opened({holdDays:120}),day=input('2026-09-03',[],5);day.actions=[bonus()];const first=stepPortfolio(prior,day),restored=JSON.parse(JSON.stringify(first.state));
 assert.equal(stepPortfolio(restored,day).replayed,true);assert.deepEqual(restored,first.state);
 const corrupt=structuredClone(first.state);corrupt.positions[code].locked_shares![0].units=corrupt.positions[code].units+1;assert.throws(()=>stepPortfolio(corrupt,input('2026-09-04',[],5)),/待到账/);
 day.actions.push(bonus({id:'duplicate-other-id'}));assert.throws(()=>stepPortfolio(prior,day),/叠乘/);
});

test('suspended ex-date keeps adjusted reference value instead of stale unadjusted close',()=>{
 const state=opened({holdDays:120}),before=state.lastResult!.nav,day=input('2026-09-03');day.actions=[bonus()];day.statuses={[code]:{verified:true,suspended:true}};day.bars[code].volume=0;
 const result=stepPortfolio(state,day);close(result.result.nav,before);close(result.state.positions[code].last_price,5);assert.match(result.result.limitations.at(-1)!,/参考价/);
 day.bars[code].volume=1;assert.throws(()=>stepPortfolio(state,day),/停牌状态与成交量冲突/);
});
