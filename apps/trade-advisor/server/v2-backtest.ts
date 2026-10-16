import {ApiError} from './store.js';
import {checkAssumptions} from './v2-store.js';
import type {Assumptions} from '../shared/v2.js';

export type HistoricalBar={date:string;open:number;close:number;high:number;low:number;volume:number;limit_up?:number;limit_down?:number};
export type HistoricalDecision={date:string;data_cutoff:string;members:string[];membership_known_at:string;picks:{code:string;action:'buy'|'observe'|'avoid'}[]};
export type ActionCoverage={verified:boolean;start:string;end:string;events:unknown[]};
export type HistoricalInput={start:string;end:string;calendar:string[];assumptions:Assumptions;decisions:HistoricalDecision[];bars:Record<string,HistoricalBar[]>;actions:Record<string,ActionCoverage>;benchmark:HistoricalBar[]};
const day=(v:string)=>{const t=Date.parse(v+'T00:00:00Z');return /^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===v;};
const code=(v:string)=>v.replace(/\.(SH|SZ)$/,'');
function indexBars(rows:HistoricalBar[]){
 const result=new Map<string,HistoricalBar>();
 for(const b of rows){
  if(!day(b.date)||result.has(b.date)||![b.open,b.close,b.high,b.low,b.volume].every(Number.isFinite)||Math.min(b.open,b.close,b.high,b.low)<=0||b.volume<0||b.high<Math.max(b.open,b.close,b.low)||b.low>Math.min(b.open,b.close,b.high))throw new ApiError('历史价格字段无效或日期重复');
  result.set(b.date,b);
 }
 return result;
}

/** Deterministic accounting only. Decisions must come from isolated historical BA sessions.
 * This function never substitutes current membership or recalculates model decisions. */
export function calculateHistoricalPortfolio(input:HistoricalInput){
 const a=checkAssumptions(input.assumptions),{start,end}=input;
 if(!day(start)||!day(end)||start>end)throw new ApiError('历史区间无效');
 const calendar=input.calendar;
 if(!calendar.length||calendar.some((d,i)=>!day(d)||i>0&&d<=calendar[i-1]))throw new ApiError('交易日历缺失、重复或未排序');
 const days=calendar.filter(d=>d>=start&&d<=end);if(!days.length)throw new ApiError('区间内没有交易日');
 const decisions=new Map<string,HistoricalDecision>();
 for(const d of input.decisions){
  if(!days.includes(d.date)||decisions.has(d.date)||d.data_cutoff>d.date||!day(d.data_cutoff)||!Number.isFinite(Date.parse(d.membership_known_at))||Date.parse(d.membership_known_at)>Date.parse(d.date+'T15:00:00+08:00'))throw new ApiError('历史决策或行业成分含未来信息、日期重复或覆盖无效');
  if(!Array.isArray(d.members)||!Array.isArray(d.picks)||d.picks.some(p=>!d.members.some(m=>code(m)===code(p.code))))throw new ApiError('历史决策证券不在当时行业范围内');
  decisions.set(d.date,d);
 }
 if(days.some(d=>!decisions.has(d)))throw new ApiError('部分交易日缺少原策略的历史判断；不能补成无推荐');
 const bars=new Map<string,Map<string,HistoricalBar>>();
 for(const [security,rows] of Object.entries(input.bars))bars.set(code(security),indexBars(rows));
 const benchmark=indexBars(input.benchmark),base=benchmark.get(days[0])?.close;
 if(!base||days.some(d=>!benchmark.has(d)))throw new ApiError('基准历史价格覆盖不足');
 const needed=new Set(input.decisions.flatMap(d=>d.picks.filter(p=>p.action==='buy').map(p=>code(p.code))));
 for(const security of needed){
  const coverage=Object.entries(input.actions).find(([s])=>code(s)===security)?.[1];
  if(!coverage?.verified||coverage.start>start||coverage.end<end||!Array.isArray(coverage.events))throw new ApiError('公司行动覆盖不足，不能计算历史收益');
  if(coverage.events.length)throw new ApiError('区间存在公司行动，现金与股本调整尚未验收；历史收益已阻断');
 }
 const half=a.cost/200,budget=a.position/100;
 let cash=1,fees=0;
 const active=new Map<string,{code:string;units:number;entry_day:string;exit_day:string|null;last_price:number;cost:number}>();
 const orders:any[]=[],curve:any[]=[],limitations=new Set<string>();
 const unfilled=(security:string,date:string,side:string,reason:string)=>orders.push({code:security,date,side,status:'unfilled',reason});
 const canTrade=(b:HistoricalBar|undefined,side:'buy'|'sell',reference:number|undefined)=>{
  if(!b)return '价格缺失或停牌';
  if(b.volume<=0)return '停牌，无成交量';
  if(!Number.isFinite(reference)||!reference||reference<=0)return '参考成交价格缺失';
  // Daily bars cannot prove an order filled at a limit price. Be conservative.
  if(!Number.isFinite(b.limit_up)||!Number.isFinite(b.limit_down))return '历史涨跌停价格未核验';
  if(b.high===b.low)return '单价封板，不能假设成交';
  if(side==='buy'&&reference>=b.limit_up!-1e-8)return '参考价达到涨停价';
  if(side==='sell'&&reference<=b.limit_down!+1e-8)return '参考价达到跌停价';
  return null;
 };
 for(const date of days){
  const previous=calendar[calendar.indexOf(date)-1],decision=decisions.get(previous);
  const pending=decision?.picks.filter(p=>p.action==='buy')||[];
  // Open orders use only yesterday's frozen decisions, before today's closing exits.
  const submitted=new Set<string>();
  for(const pick of pending){
   const security=code(pick.code);
   if(submitted.has(security)||active.has(security)){unfilled(security,date,'buy','同一标的不重复开仓');continue;}submitted.add(security);
   const b=bars.get(security)?.get(date),price=b?.[a.entry],reason=canTrade(b,'buy',price);
   if(reason){unfilled(security,date,'buy',reason);continue;}
   if(cash+1e-12<budget){unfilled(security,date,'buy','可用现金不足');continue;}
   const fee=budget-budget/(1+half),units=budget/(price!*(1+half)),exitDay=calendar[calendar.indexOf(date)+a.holdDays-1]||null;
   cash-=budget;fees+=fee;
   active.set(security,{code:security,units,entry_day:date,exit_day:exitDay,last_price:price!,cost:budget});
   orders.push({code:security,date,side:'buy',status:'filled',price,units,fee,amount:budget,exit_day:exitDay});
  }
  for(const [security,p] of active){
   const b=bars.get(security)?.get(date);
   if(b)p.last_price=b.close;else limitations.add(`${security} ${date} 缺少价格，以最近实际价格标记持仓，未视作可成交`);
   if(p.exit_day===date){
    const reason=canTrade(b,'sell',b?.close);
    if(reason){unfilled(security,date,'sell',reason);limitations.add(`${security} ${date} 约定退出失败，继续持有，不自动延期成交`);continue;}
    const gross=p.units*b!.close,fee=gross*half;cash+=gross-fee;fees+=fee;
    orders.push({code:security,date,side:'sell',status:'filled',price:b!.close,units:p.units,fee,amount:gross-fee,return_pct:((gross-fee)/p.cost-1)*100});active.delete(security);
   }
  }
  const positions=[...active.values()].map(p=>({...p,value:p.units*p.last_price}));
  const nav=cash+positions.reduce((sum,p)=>sum+p.value,0);
  if(cash<-1e-10||!Number.isFinite(nav)||nav<0)throw new ApiError('组合资金核算无效');
  curve.push({date,cash,positions,nav,benchmark:benchmark.get(date)!.close/base});
 }
 let peak=1,maxDrawdown=0;const dailyReturns:number[]=[];
 for(let i=0;i<curve.length;i++){peak=Math.max(peak,curve[i].nav);maxDrawdown=Math.max(maxDrawdown,1-curve[i].nav/peak);if(i)dailyReturns.push(curve[i].nav/curve[i-1].nav-1);}
 const mean=dailyReturns.length?dailyReturns.reduce((s,r)=>s+r,0)/dailyReturns.length:0;
 const variance=dailyReturns.length>1?dailyReturns.reduce((s,r)=>s+(r-mean)**2,0)/(dailyReturns.length-1):0;
 const exits=orders.filter(o=>o.side==='sell'&&o.status==='filled'),last=curve.at(-1)!;
 return {assumptions:a,start,end,curve,orders,positions:last.positions,cash:last.cash,nav:last.nav,return_pct:(last.nav-1)*100,benchmark_return_pct:(last.benchmark-1)*100,excess_return_pct:(last.nav-last.benchmark)*100,max_drawdown_pct:maxDrawdown*100,annualized_volatility_pct:Math.sqrt(variance*252)*100,sharpe:variance>0?mean/Math.sqrt(variance)*Math.sqrt(252):null,sharpe_risk_free_rate:0,win_rate:exits.length?exits.filter(o=>o.return_pct>0).length/exits.length*100:null,closed_positions:exits.length,fees,limitations:[...limitations],method:'初始资金权重模拟；次日参考成交；现金单列；不加杠杆，不模拟整手；费用两侧各半；未成交保留原因'};
}
