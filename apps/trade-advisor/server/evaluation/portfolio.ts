import {createHash} from 'node:crypto';
import {ApiError} from '../store.js';

/** Values use shares and currency units; weights always refer to initial capital. */
export type PortfolioPolicy={priceLimitPolicy?:'bar-only';initialCapital:number;position:number;cost:number;slippage?:number;slippageBps?:number;holdDays:number;entry:'open'|'close'};
export type PortfolioBar={date:string;open:number;close:number;high:number;low:number;volume:number;limit_up?:number;limit_down?:number};
export type SecurityStatus={verified:true;suspended:boolean;delisted?:boolean};
export type PortfolioSignal={code:string;action:'buy'|'observe'|'avoid'|'sell'};
export type CorporateAction={id:string;code:string;type:'cash_dividend'|'split'|'bonus'|'rights';exDate:string;verified:true;availableAt:string;payDate?:string;cashPerShare?:number;ratio?:number;recordDate?:string;sharesAvailableDate?:string;evidence:string};
export type PortfolioPosition={code:string;units:number;entry_day:string;holding_days:number;last_price:number;cost:number;income:number;exit_pending:boolean;locked_shares?:{id:string;units:number;availableDate:string}[]};
export type PortfolioOrder={id:string;code:string;date:string;side:'buy'|'sell';status:'filled'|'unfilled';reason?:string;price?:number;units?:number;fee?:number;amount?:number;cash_dividends?:number;total_proceeds?:number;return_pct?:number;reference?:'open'|'close'};
export type PortfolioDay={date:string;bars:Record<string,PortfolioBar>;statuses?:Record<string,SecurityStatus>;signals:PortfolioSignal[];actions?:CorporateAction[]};
export type PortfolioState={version:1;policy:PortfolioPolicy;cash:number;fees:number;positions:Record<string,PortfolioPosition>;pending:PortfolioSignal[];receivables:{id:string;code:string;amount:number;payDate:string}[];actions:Record<string,string>;lastDate:string|null;lastInputHash:string|null;days:number;lastResult:PortfolioDayResult|null};
export type PortfolioDayResult={date:string;cash:number;receivables:number;holding_value:number;nav:number;positions:PortfolioPosition[];orders:PortfolioOrder[];events:{id:string;type:string;code:string;amount?:number;shares?:number;message:string}[];limitations:string[]};
const finite=(n:unknown):n is number=>typeof n==='number'&&Number.isFinite(n);
export function restrictedUnits(position:PortfolioPosition){
 const locks=position.locked_shares??[],ids=new Set<string>();let units=0;
 if(!Array.isArray(locks))throw new ApiError('送转待到账记录无效');
 for(const lock of locks){if(!lock||typeof lock.id!=='string'||!lock.id||ids.has(lock.id)||!finite(lock.units)||lock.units<=0||!validDay(lock.availableDate))throw new ApiError('送转待到账股数、日期或事件无效');ids.add(lock.id);units+=lock.units;}
 if(!finite(units)||units>position.units+1e-8*Math.max(1,position.units))throw new ApiError('待到账股数超过实际权益数量');
 return units;
}
const validDay=(d:string)=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
const fingerprint=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export function createPortfolio(policy:PortfolioPolicy):PortfolioState{
 const slippage=policy.slippage??(policy.slippageBps??0)/100;
 if(!finite(policy.initialCapital)||policy.initialCapital<=0||!finite(policy.position)||policy.position<=0||policy.position>100||!finite(policy.cost)||policy.cost<0||policy.cost>5||!finite(slippage)||slippage<0||slippage>5||policy.slippageBps!==undefined&&(!finite(policy.slippageBps)||policy.slippageBps<0||policy.slippageBps>500)||policy.slippage!==undefined&&policy.slippageBps!==undefined&&Math.abs(policy.slippage-policy.slippageBps/100)>1e-12||!Number.isInteger(policy.holdDays)||policy.holdDays<1||policy.holdDays>120||!['open','close'].includes(policy.entry))throw new ApiError('组合冻结参数无效');
 return {version:1,policy:{...policy,slippage,slippageBps:slippage*100},cash:policy.initialCapital,fees:0,positions:{},pending:[],receivables:[],actions:{},lastDate:null,lastInputHash:null,days:0,lastResult:null};
}
function validateBar(bar:PortfolioBar,date:string){
 if(bar.date!==date||![bar.open,bar.close,bar.high,bar.low,bar.volume].every(finite)||Math.min(bar.open,bar.close,bar.high,bar.low)<=0||bar.volume<0||bar.high<Math.max(bar.open,bar.close,bar.low)||bar.low>Math.min(bar.open,bar.close,bar.high))throw new ApiError('历史价格字段无效');
 if(bar.limit_up!==undefined&&(!finite(bar.limit_up)||bar.limit_up<=0)||bar.limit_down!==undefined&&(!finite(bar.limit_down)||bar.limit_down<=0)||bar.limit_up!==undefined&&bar.limit_down!==undefined&&bar.limit_up<bar.limit_down)throw new ApiError('历史涨跌停价格无效');
}
/** One transaction-sized trading day. Never mutates the supplied state.
 * Persist returned state atomically with orders. Replaying the identical last day is a no-op;
 * an altered replay is rejected rather than silently changing historical accounting.
 * Caller proves PIT/coverage before supplying data; verified is a required assertion, not inferred here. */
export function stepPortfolio(previous:PortfolioState,input:PortfolioDay):{state:PortfolioState;result:PortfolioDayResult;replayed:boolean}{
 if(previous.version!==1||!validDay(input.date))throw new ApiError('组合状态或交易日期无效');
 const hash=fingerprint(input);
 if(previous.lastDate===input.date){if(previous.lastInputHash!==hash||!previous.lastResult)throw new ApiError('相同日期的组合输入发生变化',409);return {state:structuredClone(previous),result:structuredClone(previous.lastResult),replayed:true};}
 if(previous.lastDate&&input.date<previous.lastDate)throw new ApiError('组合交易日不能倒退');
 const state:PortfolioState=structuredClone(previous),p=state.policy,date=input.date;
 createPortfolio(p); // Validate frozen policy, including restored states.
 const orders:PortfolioOrder[]=[],events:PortfolioDayResult['events']=[],limitations:string[]=[];
 for(const [security,bar] of Object.entries(input.bars))validateBar(bar,date);
 if(!Array.isArray(input.signals)||input.signals.some(s=>!/^\d{6}\.(SH|SZ)$/.test(s.code)||!['buy','observe','avoid','sell'].includes(s.action)))throw new ApiError('历史信号格式无效');
 const event=(id:string,type:string,security:string,message:string,amount?:number,shares?:number)=>events.push({id,type,code:security,message,...(amount===undefined?{}:{amount}),...(shares===undefined?{}:{shares})});
 for(const position of Object.values(state.positions)){
  restrictedUnits(position);
  if(position.locked_shares){for(const lock of position.locked_shares.filter(lock=>lock.availableDate<=date))event(lock.id+':available','bonus_available',position.code,'送转股份已到可交易日期',undefined,lock.units);position.locked_shares=position.locked_shares.filter(lock=>lock.availableDate>date);}
 }
 const bonusCodes=new Set<string>();
 for(const action of [...input.actions||[]].sort((a,b)=>(a.type==='cash_dividend'?0:1)-(b.type==='cash_dividend'?0:1))){
  if(!action.id||!/^\d{6}\.(SH|SZ)$/.test(action.code)||action.verified!==true||!action.evidence||!validDay(action.exDate)||typeof action.availableAt!=='string'||!/(?:Z|[+-]\d{2}:\d{2})$/.test(action.availableAt)||!Number.isFinite(Date.parse(action.availableAt))||Date.parse(action.availableAt)>Date.parse(date+'T09:30:00+08:00')||!['cash_dividend','split','bonus','rights'].includes(action.type))throw new ApiError('公司行动类型、证据或可得日期未核验');
  const actionHash=fingerprint(action);
  if(state.actions[action.id]){if(state.actions[action.id]!==actionHash)throw new ApiError('公司行动证据冲突');continue;}
  if(action.exDate!==date)throw new ApiError('公司行动未在对应除权日处理');
  const position=state.positions[action.code];
  if(action.type==='cash_dividend'||action.type==='bonus'){
   if(!action.recordDate||!validDay(action.recordDate)||action.recordDate>=date)throw new ApiError('公司行动登记日未核验');
   if(previous.lastDate&&action.recordDate!==previous.lastDate)throw new ApiError('公司行动登记日不对应上一交易日，跨期登记权益需单独核验');
   // Today's release does not prove these shares were registered yesterday.
   const registeredPosition=previous.positions[action.code];
   if(registeredPosition&&(registeredPosition.locked_shares??[]).some(lock=>lock.availableDate>action.recordDate!))throw new ApiError('登记日存在待到账股份，后续分配的合资格股数需单独核验');
  }
  if(action.type==='cash_dividend'){
   if(!finite(action.cashPerShare)||action.cashPerShare<0||!action.payDate||!validDay(action.payDate)||action.payDate<action.exDate)throw new ApiError('分红金额或付款日期未核验');
   const amount=(position?.units||0)*action.cashPerShare;
   if(position){if(position.last_price<=action.cashPerShare)throw new ApiError('除息调整后的参考价格无效');position.last_price-=action.cashPerShare;}
   if(amount>0){state.receivables.push({id:action.id,code:action.code,amount,payDate:action.payDate});position!.income+=amount;}
   event(action.id,'dividend_receivable',action.code,'除息登记应收分红，尚未作为可用现金',amount);
  }else if(action.type==='split'){
   if(!finite(action.ratio)||action.ratio<=0)throw new ApiError('拆并股比例未核验');
   if(position){position.units*=action.ratio;position.last_price/=action.ratio;for(const lock of position.locked_shares??[])lock.units*=action.ratio;}
   event(action.id,'split',action.code,'拆并股调整数量及待到账股份单位，总成本保持不变');
  }else if(action.type==='bonus'){
   if(bonusCodes.has(action.code))throw new ApiError('同一证券同日送转须先合并核验，不能叠乘比例');bonusCodes.add(action.code);
   if(!finite(action.ratio)||action.ratio<=1||!action.recordDate||!validDay(action.recordDate)||action.recordDate>=date||!action.sharesAvailableDate||!validDay(action.sharesAvailableDate)||action.sharesAvailableDate<date)throw new ApiError('送转比例、登记日或股份可交易日期未核验');
   if(previous.lastDate&&action.recordDate!==previous.lastDate)throw new ApiError('送转登记日不对应上一交易日，跨期登记权益需单独核验');
   const shares=(position?.units??0)*(action.ratio-1);
   if(position){position.units+=shares;position.last_price/=action.ratio;if(action.sharesAvailableDate>date){position.locked_shares??=[];position.locked_shares.push({id:action.id,units:shares,availableDate:action.sharesAvailableDate});}}
   event(action.id,'bonus_entitlement',action.code,action.sharesAvailableDate>date?'登记送转权益，尚未到可交易日期':'送转股份当日可交易',undefined,shares);
  }else event(action.id,'rights_ignored',action.code,'按冻结规则不参与配股');
  state.actions[action.id]=actionHash;
 }
 for(const receivable of state.receivables.filter(r=>r.payDate<=date)){
  state.cash+=receivable.amount;event(receivable.id+':paid','dividend_paid',receivable.code,'现金分红已到账',receivable.amount);
 }
 state.receivables=state.receivables.filter(r=>r.payDate>date);
 const half=p.cost/200,slippage=(p.slippage??0)/100;
 const trade=(security:string,side:'buy'|'sell',reference:'open'|'close')=>{
  const bar=input.bars[security],status=input.statuses?.[security],position=state.positions[security];
  const id=`${date}:${side}:${reference}:${orders.length}:${security}`;
  const fail=(reason:string)=>{orders.push({id,code:security,date,side,status:'unfilled',reason,reference});return false;};
  if(status?.verified&&status.delisted)return fail('已退市，不能假设成交或兑付');
  if(status?.verified&&status.suspended)return fail('已核验停牌');
  if(!bar)return fail('价格缺失，不能假设成交');
  if(bar.volume<=0)return fail('无成交量，不能假设成交');
  if(p.priceLimitPolicy!=='bar-only'&&(!finite(bar.limit_up)||!finite(bar.limit_down)))return fail('历史涨跌停价格未核验');
  if(side==='sell'&&position?.entry_day===date)return fail('T+1限制，买入当日不能卖出');
  if(side==='sell'&&position&&restrictedUnits(position)>0)return fail('送转股份尚未到可交易日期，整笔退出顺延');
  const price=bar[reference]*(side==='buy'?1+slippage:1-slippage);
  if(price>bar.high+1e-8||price<bar.low-1e-8)return fail('滑点后的价格超出当日成交范围');
  if(side==='buy'&&finite(bar.limit_up)&&price>=bar.limit_up-1e-8)return fail('参考价达到涨停价');
  if(side==='sell'&&finite(bar.limit_down)&&price<=bar.limit_down+1e-8)return fail('参考价达到跌停价');
  if(side==='buy'){
   if(position)return fail('同一标的不重复开仓');
   const budget=p.initialCapital*p.position/100;
   if(state.cash+1e-10<budget)return fail('可用现金不足');
   const units=budget/(price*(1+half)),fee=budget-budget/(1+half);
   state.cash-=budget;state.fees+=fee;state.positions[security]={code:security,units,entry_day:date,holding_days:0,last_price:price,cost:budget,income:0,exit_pending:false};
   orders.push({id,code:security,date,side,status:'filled',reference,price,units,fee,amount:budget});
  }else{
   if(!position)return fail('没有可卖持仓');
   const gross=position.units*price,fee=gross*half,amount=gross-fee;
   state.cash+=amount;state.fees+=fee;orders.push({id,code:security,date,side,status:'filled',reference,price,units:position.units,fee,amount,cash_dividends:position.income,total_proceeds:amount+position.income,return_pct:((amount+position.income)/position.cost-1)*100});delete state.positions[security];
  }
  return true;
 };
 // Prior blocked exits and yesterday's close-triggered sells execute before new open buys.
 const sells=new Set(state.pending.filter(s=>s.action==='sell').map(s=>s.code));
 for(const position of Object.values(state.positions))if(position.exit_pending||sells.has(position.code)){
  if(!trade(position.code,'sell','open'))position.exit_pending=true;
 }
 const buys=state.pending.filter(s=>s.action==='buy'),submitted=new Set<string>();
 const buy=()=>{for(const signal of buys){if(submitted.has(signal.code)){orders.push({id:`${date}:duplicate:${orders.length}`,code:signal.code,date,side:'buy',status:'unfilled',reason:'同一标的不重复开仓'});continue;}submitted.add(signal.code);trade(signal.code,'buy',p.entry);}};
 if(p.entry==='open')buy();
 for(const position of Object.values(state.positions)){
  position.holding_days++;
  // Orders scheduled before this session may use its close; new closing signals may not.
  if(!position.exit_pending&&position.holding_days>=p.holdDays){if(!trade(position.code,'sell','close'))position.exit_pending=true;}
 }
 if(p.entry==='close'){
  buy();
  for(const position of Object.values(state.positions))if(position.entry_day===date){position.holding_days=1;if(p.holdDays===1)position.exit_pending=true;}
 }
 for(const position of Object.values(state.positions)){
  const bar=input.bars[position.code],status=input.statuses?.[position.code];
  if(restrictedUnits(position)>0)limitations.push(`${position.code} 回测期间有送转股份待到账，相关整笔退出按规则顺延`);
  if(status?.delisted)throw new ApiError(`${position.code} 退市兑付未核验，不能发布完整净值`);
  if(status?.verified&&status.suspended){if(bar&&bar.volume>0)throw new ApiError(`${position.code} 停牌状态与成交量冲突`);limitations.push(`${position.code} 已核验停牌，按最近真实价及已核验公司行动调整后的参考价估值，不视为可成交`);}
  else if(bar)position.last_price=bar.close;
  else throw new ApiError(`${position.code} ${date} 持仓估值缺价，不能发布完整净值`);
 }
 const holding=Object.values(state.positions).reduce((s,v)=>s+v.units*v.last_price,0),receivables=state.receivables.reduce((s,v)=>s+v.amount,0),nav=state.cash+holding+receivables;
 if(!finite(state.cash)||state.cash<-1e-8||!finite(nav)||nav<0)throw new ApiError('组合资金核算无效');
 const result:PortfolioDayResult={date,cash:state.cash,receivables,holding_value:holding,nav,positions:structuredClone(Object.values(state.positions)),orders,events,limitations};
 state.pending=structuredClone(input.signals);state.lastDate=date;state.lastInputHash=hash;state.lastResult=structuredClone(result);state.days++;
 return {state,result,replayed:false};
}
