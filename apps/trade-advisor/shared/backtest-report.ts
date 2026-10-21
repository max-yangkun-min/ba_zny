import type {BacktestJob} from './evaluation';
const number=(v:unknown):v is number=>typeof v==='number'&&Number.isFinite(v);
/** Views derived only from the saved ledger. Missing values remain gaps. */
export function backtestReport(job:BacktestJob){
  const result=job.result||{},rows=Array.isArray(result.curve)?result.curve:[],orders=Array.isArray(result.orders)?result.orders:[];
  let peak=1,benchmarkPeak=1;
  const curve=rows.map((r:any,i:number)=>{
    const nav=number(r.nav)?r.nav:null,benchmark=number(r.benchmark)?r.benchmark:null,previous=i?rows[i-1]:null;
    if(nav!==null)peak=Math.max(peak,nav);if(benchmark!==null)benchmarkPeak=Math.max(benchmarkPeak,benchmark);
    return {date:r.date,nav,benchmark,returnPct:nav===null?null:(nav-1)*100,benchmarkPct:benchmark===null?null:(benchmark-1)*100,
      excessPct:nav===null||benchmark===null?null:(nav-benchmark)*100,
      drawdown:nav===null?null:(nav/peak-1)*100,benchmarkDrawdown:benchmark===null?null:(benchmark/benchmarkPeak-1)*100,
      dailyPct:i&&nav!==null&&number(previous?.nav)&&previous.nav>0?(nav/previous.nav-1)*100:null,
      benchmarkDailyPct:i&&benchmark!==null&&number(previous?.benchmark)&&previous.benchmark>0?(benchmark/previous.benchmark-1)*100:null,
      cash:number(r.cash)?r.cash:null,holdingValue:number(r.holding_value)?r.holding_value:null,receivables:number(r.receivables)?r.receivables:null,
      positionCount:Array.isArray(r.positions)?r.positions.length:null};
  });
  const filled=orders.filter((o:any)=>o.status==='filled'),unfilled=orders.filter((o:any)=>o.status==='unfilled'),buys=filled.filter((o:any)=>o.side==='buy'),sells=filled.filter((o:any)=>o.side==='sell');
  const allCash=curve.length>0&&filled.length===0&&curve.every((r:any)=>r.holdingValue===0&&r.positionCount===0);
  const conclusions:string[]=[];
  if(allCash)conclusions.push('本区间没有成交或持仓，组合保持现金。收益为零不等于策略有效；请结合逐时点判断与未成交记录核对原因。');
  else if(!filled.length)conclusions.push('本区间未记录已成交订单；资料不足时不能据此认定没有信号，也不能推断策略已得到验证。');
  else conclusions.push(`保存的账本记录${buys.length}笔买入、${sells.length}笔卖出。收益按已确认的成交、仓位和成本假设核算，属于假设组合。`);
  if(allCash&&number(result.excess_return_pct)&&result.excess_return_pct>0)conclusions.push('现金组合相对基准的正超额来自避开基准下跌，不能据此归因为选股能力。');
  if(number(result.return_pct)&&number(result.benchmark_return_pct))conclusions.push(`组合区间收益${result.return_pct.toFixed(2)}%，基准${result.benchmark_return_pct.toFixed(2)}%；差额采用收益率相减口径，不是额外一笔可实现收益。`);
  if(unfilled.length)conclusions.push(`有${unfilled.length}条未成交记录，原因与资金去向保留在成交明细中。`);
  if(curve.length<20)conclusions.push(`当前仅${curve.length}个交易日，样本较短，不能据此判断方法稳定性；年化、波动及夏普仅作公式换算参考。`);
  const issues:string[]=[];
  if(!curve.length)issues.push('没有保存组合逐日曲线，不能补画或重构收益过程。');
  if(curve.some((r:any)=>r.nav===null||r.benchmark===null))issues.push('部分日期的组合或基准净值缺失，图中保留断点，不插值补齐。');
  const last=curve.at(-1);if(last&&number(last.returnPct)&&number(result.return_pct)&&Math.abs(last.returnPct-result.return_pct)>1e-6)issues.push('曲线期末收益与已保存汇总不一致，请核对原始核算记录；页面未覆盖原值。');
  return {curve,orders,filled,unfilled,buys,sells,allCash,conclusions,issues};
}
