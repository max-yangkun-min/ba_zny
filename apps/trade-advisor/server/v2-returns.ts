import type {Recommendation} from '../shared/v2.js';
import {ApiError} from './store.js';
import {checkAssumptions} from './v2-store.js';
type Query=(key:string,params:any)=>Promise<any>;
const positive=(v:any)=>Number.isFinite(v)&&v>0;
const code=(v:string)=>v.replace(/\.(SH|SZ)$/,'');
export async function evaluateRecommendation(rec:Recommendation,recommendedAt:string,asOf:string,query:Query,evaluationTime=new Date()){
 const a=checkAssumptions(rec.assumptions),day=new Date(recommendedAt).toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'}),today=evaluationTime.toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'}),clock=evaluationTime.toLocaleTimeString('en-GB',{timeZone:'Asia/Shanghai',hour12:false});
 if(!/^\d{4}-\d{2}-\d{2}$/.test(asOf)||asOf<day||asOf>today)throw new ApiError('评估日期须在原推荐日期与今天之间');
 const evidence:any[]=[],read:Query=async(key,params)=>{const r=await query(key,params);evidence.push({key,params,...r});return r;};
 const rawCalendar=(await read('calendar',{start:day,end:asOf})).data as string[];
 if(!Array.isArray(rawCalendar)||rawCalendar.some(d=>typeof d!=='string'))throw new ApiError('评估区间交易日历不足');
 const calendar=[...new Set(rawCalendar.filter(d=>d>=day&&d<=asOf))].sort();if(!calendar.length)throw new ApiError('评估区间交易日历不足');
 const entryDay=calendar.find(d=>d>day),half=a.cost/200;let cash=1,fees=0,exitCash=0;const positions:any[]=[],limitations:string[]=[],opened=new Set<string>();
 for(const pick of rec.picks){
  const row:any={code:pick.code,name:pick.name,action:pick.action,reasons:pick.reasons,risks:pick.risks,original_evidence:pick.evidence,return_pct:null,price_change_pct:null};
  if(pick.action!=='buy'){
   row.status=pick.action==='observe'?'observing':'avoided';row.reason=pick.action==='observe'?'原建议为观察，未纳入模拟建仓':'原建议为规避，未纳入模拟建仓';
   const original=((rec as any).data_evidence||[]).find((e:any)=>e.key==='daily'&&code(e.params?.code||'')===code(pick.code))?.data;
   const baseline=Array.isArray(original)?original.filter((b:any)=>b.date<=day&&positive(b.close)).at(-1):null;
   row.reference_price=baseline?.close;row.reference_day=baseline?.date;
   if(asOf>day){try{
    const bars=(await read('daily',{code:pick.code,start:baseline?.date||day,end:asOf,adjust:'none'})).data;
    const first=baseline||bars?.find((b:any)=>b.date===day),last=bars?.filter((b:any)=>b.date<=asOf&&positive(b.close)).at(-1);
    if(first&&last){row.reference_price=first.close;row.reference_day=first.date;row.evaluated_price=last.close;row.evaluated_day=last.date;row.price_change_pct=(last.close/first.close-1)*100;row.price_change_note='未复权价格变化，仅供观察，不计入组合收益';}
    else row.reason+='；原始参考价或评估价格缺失';
   }catch{row.reason+='；评估行情不可用';limitations.push(`${pick.code} 观察行情不可用，未填补价格`);}}
   else row.reason+='；尚未进入后续交易日，价格变化暂不评估';
   positions.push(row);continue;
  }
  const security=code(pick.code);
  if(opened.has(security)){positions.push({...row,status:'unfilled',reason:'同一标的不重复开仓'});continue;}
  if(!entryDay||entryDay===today&&clock<(a.entry==='open'?'09:30:00':'15:00:00')){positions.push({...row,status:'waiting',reason:!entryDay?'尚未到下一交易日':a.entry==='open'?'参考成交日尚未开盘':'参考成交日尚未收盘'});continue;}
  const bars=(await read('daily',{code:pick.code,start:entryDay,end:asOf,adjust:'none'})).data as any[];
  const actions=(await read('corporate_actions',{code:pick.code,start:entryDay,end:asOf})).data;
  if(actions?.verified!==true||!Array.isArray(actions.events))throw new ApiError('公司行动资料覆盖未核实，收益评估已阻断');
  if(actions.events.length)throw new ApiError('区间包含公司行动，现金/股本处理尚未验证；不使用当前复权价估算历史收益');
  const first=bars.find(b=>b.date===entryDay),exitDay=calendar[calendar.indexOf(entryDay)+Math.max(1,a.holdDays-1)];
  if(!first||first.volume<=0||first.high===first.low){positions.push({...row,status:'unfilled',reason:!first?'参考成交价格缺失':'停牌或单价封板，未按理想价格成交'});continue;}
  const budget=a.position/100;if(cash+1e-12<budget){positions.push({...row,status:'unfilled',reason:'可用现金不足'});continue;}
  const price=first[a.entry];if(!positive(price))throw new ApiError('参考成交价无效');
  const target=exitDay?bars.find(b=>b.date===exitDay):null,last=bars.filter(b=>b.date<=asOf&&positive(b.close)).at(-1);if(!last)throw new ApiError('评估参考价格缺失');
  const awaitingClose=exitDay===today&&clock<'15:00:00';let exit=awaitingClose?null:target;const exitBlocked=!!exitDay&&exitDay<=asOf&&!awaitingClose&&(!target||target.volume<=0||target.high===target.low);if(exitBlocked)exit=null;
  const reference=exit?.close||last.close,units=budget/(price*(1+half)),buyFee=budget-budget/(1+half),sellFee=exit?units*reference*half:0,value=units*reference-sellFee;
  cash-=budget;fees+=buyFee+sellFee;opened.add(security);if(exit)exitCash+=value;
  positions.push({...row,status:exit?'exited':exitBlocked?'exit_unfilled':'holding',reason:exitBlocked?(!target?'约定退出日缺价或停牌':'约定退出日不可成交'):awaitingClose?'约定退出日尚未收盘，仅按当前价格评估持仓':!exitDay?'持有窗口尚未结束':undefined,entry_day:entryDay,exit_day:exitDay||null,entry_price:price,evaluated_day:exit?.date||last.date,evaluated_price:reference,units,budget,value,holding_value:exit?0:value,buy_fee:buyFee,sell_fee:sellFee,return_pct:(value/budget-1)*100,cost_included:true});
  if(exitBlocked)limitations.push(`${pick.code} 约定退出日不可成交，继续持有，不自动假设延期卖出`);
 }
 cash+=exitCash;const invested=positions.filter(p=>p.budget),total=cash+invested.reduce((sum,p)=>sum+p.holding_value,0);let benchmark:any=null;
 if(invested.length&&entryDay){try{
  const bars=(await read('daily',{code:a.benchmark,start:entryDay,end:asOf,adjust:'none'})).data,first=bars?.find((b:any)=>b.date===entryDay),last=bars?.filter((b:any)=>b.date<=asOf).at(-1);
  if(!positive(first?.[a.entry])||!positive(last?.close))throw new Error('missing');
  benchmark={code:a.benchmark,entry_day:entryDay,entry_price:first[a.entry],evaluated_day:last.date,evaluated_price:last.close,return_pct:(last.close/first[a.entry]-1)*100,method:'同期指数价格变化，不含股息和交易成本'};
 }catch{limitations.push('基准历史价格不可用，未填补基准或超额收益');}}
 const counts={total:rec.picks.length,buy:rec.picks.filter(p=>p.action==='buy').length,observe:rec.picks.filter(p=>p.action==='observe').length,avoid:rec.picks.filter(p=>p.action==='avoid').length,filled:invested.length,waiting:positions.filter(p=>p.status==='waiting').length,exited:positions.filter(p=>p.status==='exited').length};
 const explanation=!counts.total?'原推荐没有标的，未建立模拟仓位。':!counts.buy?'原推荐仅包含观察或规避建议，未建立模拟仓位；0% 表示现金保持不变。':!counts.filled?'尚无模拟成交，资金保持现金；请查看逐标的等待或未成交原因。':'按原建议和冻结假设评估；已退出资金计回现金，持有价值单列。';
 return {evaluated_at:asOf,evaluation_time:evaluationTime.toISOString(),recommended_at:recommendedAt,assumptions:a,positions,counts,explanation,cash,cash_pct:total?cash/total*100:0,holding_value:total-cash,nav:total,return_pct:(total-1)*100,fees,benchmark,excess_return_pct:benchmark?(total-1)*100-benchmark.return_pct:null,limitations,data_evidence:evidence,source:'通达信',method:'权重模拟；不模拟整手；观察/规避不建仓；已退出扣双边成本并回收现金，持有中仅扣买入成本'};
}
