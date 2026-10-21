import {decisionDates,type DecisionFrequency} from './schedule.js';
import {ApiError} from '../store.js';
import {checkAssumptions} from './policy.js';
import type {Assumptions} from '../../shared/v2.js';
import {createPortfolio,stepPortfolio,type PortfolioBar,type CorporateAction,type SecurityStatus,type PortfolioSignal} from './portfolio.js';

export type HistoricalBar=PortfolioBar;
export type HistoricalDecision={date:string;decision_at?:string;data_cutoff:string;members:string[];membership_known_at:string;picks:{code:string;action:'buy'|'observe'|'avoid'|'sell'}[]};
export type ActionCoverage={verified:boolean;start:string;end:string;events:unknown[]};
export type HistoricalInput={mode?:'snapshot-price';limitations?:string[];start:string;end:string;calendar:string[];frequency?:DecisionFrequency;assumptions:Assumptions;initialCapital?:number;slippage?:number;slippageBps?:number;decisions:HistoricalDecision[];bars:Record<string,HistoricalBar[]>;actions:Record<string,ActionCoverage>;benchmark:HistoricalBar[];statuses?:Record<string,Record<string,SecurityStatus>>};
const day=(v:string)=>{const t=Date.parse(v+'T00:00:00Z');return /^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===v;};
const timestamp=(v:string)=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v)&&day(v.slice(0,10))&&Number.isFinite(Date.parse(v));
const security=(v:string)=>/^\d{6}\.(SH|SZ)$/.test(v)?v:/^[56]/.test(v)?v+'.SH':v+'.SZ';
function indexBars(rows:HistoricalBar[]){const out=new Map<string,HistoricalBar>();for(const b of rows){if(!day(b.date)||out.has(b.date)||![b.open,b.close,b.high,b.low,b.volume].every(Number.isFinite)||Math.min(b.open,b.close,b.high,b.low)<=0||b.volume<0||b.high<Math.max(b.open,b.close,b.low)||b.low>Math.min(b.open,b.close,b.high))throw new ApiError('历史价格字段无效或日期重复');out.set(b.date,b);}return out;}

/** Research decisions and PIT data are frozen upstream; deterministic code owns the ledger. */
export function calculateHistoricalPortfolio(input:HistoricalInput){
 const a=checkAssumptions(input.assumptions,input.mode==='snapshot-price'),{start,end}=input,calendar=input.calendar;
 if(!day(start)||!day(end)||start>end)throw new ApiError('历史区间无效');
 if(!calendar.length||calendar.some((d,i)=>!day(d)||i>0&&d<=calendar[i-1]))throw new ApiError('交易日历缺失、重复或未排序');
 const days=calendar.filter(d=>d>=start&&d<=end);if(!days.length)throw new ApiError('区间内没有交易日');
 const scheduled=new Set(decisionDates(calendar,start,end,input.frequency));
 const decisions=new Map<string,HistoricalDecision>();
 for(const d of input.decisions){
  const at=d.decision_at||d.date+'T15:00:00+08:00',dataAt=day(d.data_cutoff)?d.data_cutoff+'T15:00:00+08:00':d.data_cutoff;
  if(!scheduled.has(d.date)||decisions.has(d.date)||!timestamp(at)||new Date(Date.parse(at)+8*3600000).toISOString().slice(0,10)!==d.date||!timestamp(dataAt)||Date.parse(dataAt)>Date.parse(at)||!timestamp(d.membership_known_at)||input.mode!=='snapshot-price'&&Date.parse(d.membership_known_at)>Date.parse(at))throw new ApiError('历史决策或行业成分含未来信息、日期重复或覆盖无效');
  if(!Array.isArray(d.members)||!Array.isArray(d.picks)||d.picks.some(p=>p.action!=='sell'&&!d.members.some(m=>security(m)===security(p.code))))throw new ApiError('历史决策证券不在当时行业范围内');
  decisions.set(d.date,d);
 }
 if([...scheduled].some(d=>!decisions.has(d)))throw new ApiError('部分交易日缺少原策略的历史判断；不能补成无推荐');
 const bars=new Map(Object.entries(input.bars).map(([s,rows])=>[security(s),indexBars(rows)]));
 const benchmark=indexBars(input.benchmark),base=benchmark.get(days[0])?.close;
 if(!base||days.some(d=>!benchmark.has(d)))throw new ApiError('基准历史价格覆盖不足');
 const needed=new Set(input.decisions.flatMap(d=>d.picks.filter(p=>p.action==='buy').map(p=>security(p.code))));
 const actions:CorporateAction[]=[];
 for(const s of input.mode==='snapshot-price'?[]:needed){
  const coverage=Object.entries(input.actions).find(([key])=>security(key)===s)?.[1];
  if(coverage?.verified!==true||!day(coverage.start)||!day(coverage.end)||coverage.start>coverage.end||coverage.start>start||coverage.end<end||!Array.isArray(coverage.events))throw new ApiError('公司行动覆盖不足，不能计算历史收益');
  for(const event of coverage.events){const e=event as CorporateAction;if(!e||typeof e!=='object'||e.code!==s||e.verified!==true||!day(e.exDate)||e.exDate>=start&&e.exDate<=end&&!days.includes(e.exDate))throw new ApiError('公司行动类型、证据或日期未核验');actions.push(e);}
 }
 let state=createPortfolio({initialCapital:input.initialCapital??1,position:a.position,cost:a.cost,slippage:input.slippage,slippageBps:input.slippageBps,holdDays:a.holdDays,entry:a.entry,...(input.mode==='snapshot-price'?{priceLimitPolicy:'bar-only' as const}:{})});
 const orders:any[]=[],curve:any[]=[],events:any[]=[],limitations=new Set<string>(input.limitations||[]);
 for(const date of days){
  const dayBars:Record<string,PortfolioBar>={};for(const [s,index] of bars){const b=index.get(date);if(b)dayBars[s]=b;}
  const signals:PortfolioSignal[]=(decisions.get(date)?.picks||[]).map(p=>({...p,code:security(p.code)}));
  const decision=decisions.get(date);
  const heldBefore=new Set(Object.keys(state.positions));
  const step=stepPortfolio(state,{date,bars:dayBars,signals,statuses:input.statuses?.[date],actions:actions.filter(e=>e.exDate===date)});state=step.state;
  if(signals.some(signal=>signal.action==='sell'&&!decision?.members.some(member=>security(member)===signal.code)&&!heldBefore.has(signal.code)&&!state.positions[signal.code]))throw new ApiError('历史卖出证券不在当时行业范围内且没有实际持仓');
  orders.push(...step.result.orders.map(o=>({...o,code:o.code.slice(0,6)})));events.push(...step.result.events);
  for(const message of step.result.limitations)limitations.add(message);
  for(const order of step.result.orders)if(order.side==='sell'&&order.status==='unfilled')limitations.add(`${order.code} ${date} 约定退出失败，下一交易日开盘重试：${order.reason}`);
  curve.push({...step.result,positions:step.result.positions.map(p=>({...p,value:p.units*p.last_price})),nav:step.result.nav/state.policy.initialCapital,benchmark:benchmark.get(date)!.close/base});
 }
 let peak=1,maxDrawdown=0;const returns:number[]=[];
 for(let i=0;i<curve.length;i++){peak=Math.max(peak,curve[i].nav);maxDrawdown=Math.max(maxDrawdown,1-curve[i].nav/peak);returns.push(curve[i].nav/(i?curve[i-1].nav:1)-1);}
 const mean=returns.reduce((s,r)=>s+r,0)/returns.length,variance=returns.length>1?returns.reduce((s,r)=>s+(r-mean)**2,0)/(returns.length-1):0;
 const exits=orders.filter(o=>o.side==='sell'&&o.status==='filled'),last=curve.at(-1)!,initial=state.policy.initialCapital;
 return {mode:input.mode||'strict-pit',decision_frequency:input.frequency||'daily',decision_dates:[...scheduled],assumptions:a,initial_capital:initial,slippage:state.policy.slippage,start,end,curve,orders,events,checkpoint:state,positions:last.positions,cash:last.cash,receivables:last.receivables,nav:last.nav,return_pct:(last.nav-1)*100,annualized_return_pct:(Math.pow(last.nav,252/curve.length)-1)*100,benchmark_return_pct:(last.benchmark-1)*100,excess_return_pct:(last.nav-last.benchmark)*100,max_drawdown_pct:maxDrawdown*100,annualized_volatility_pct:Math.sqrt(variance*252)*100,sharpe:variance>0?mean/Math.sqrt(variance)*Math.sqrt(252):null,sharpe_risk_free_rate:0,win_rate:exits.length?exits.filter(o=>o.return_pct>0).length/exits.length*100:null,closed_positions:exits.length,fees:state.fees,turnover:orders.filter(o=>o.status==='filled').reduce((s,o)=>s+Math.abs(o.price*o.units),0)/initial,limitations:[...limitations],method:'初始资金权重模拟；次日参考成交；T+1；受阻退出次日开盘重试；现金及应收单列；不加杠杆，不模拟整手；费用两侧各半；未成交保留原因'};
}
