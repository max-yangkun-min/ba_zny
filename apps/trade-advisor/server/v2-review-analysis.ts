import {ApiError} from './store.js';

/** Descriptive raw-price statistics, never simulated profit or adjusted history. */
export function reviewMetrics(input:any[],cutoff:string){
 const bars=input.filter(b=>b.date<=cutoff&&Number.isFinite(b.close)&&b.close>0).sort((a,b)=>a.date.localeCompare(b.date));
 const last=bars.at(-1);if(!last)throw new ApiError('没有可用日K，不能形成股票跟踪结论',422);
 const mean=(key:string,n:number)=>bars.length>=n&&bars.slice(-n).every(b=>Number.isFinite(b[key]))?bars.slice(-n).reduce((s,b)=>s+b[key],0)/n:null;
 const change=(n:number)=>bars.length>n?(last.close/bars.at(-n-1).close-1)*100:null;
 let consecutive_up=0;for(let i=bars.length-1;i>0&&bars[i].close>bars[i-1].close;i--)consecutive_up++;
 return {last_day:last.date,last_close:last.close,bars:bars.length,change_1d_pct:change(1),change_5d_pct:change(5),change_20d_pct:change(20),ma5:mean('close',5),ma20:mean('close',20),volume_ratio_5:bars.length>=6&&bars.slice(-6,-1).every(b=>Number.isFinite(b.volume)&&b.volume>0)?last.volume/(bars.slice(-6,-1).reduce((s,b)=>s+b.volume,0)/5):null,consecutive_up,high_20:bars.length>=20&&bars.slice(-20).every(b=>Number.isFinite(b.high)&&b.high>0)?Math.max(...bars.slice(-20).map(b=>b.high)):null,low_20:bars.length>=20&&bars.slice(-20).every(b=>Number.isFinite(b.low)&&b.low>0)?Math.min(...bars.slice(-20).map(b=>b.low)):null,method:'未复权日K描述统计；价格跳变可能来自公司行动，不据此计算可实现收益。最近一根日K可能尚未收盘，以来源时点为准。'};
}
export const REVIEW_CONTRACT='JSON 对象 {summary:string, stocks:[{code:string, verdict:"valid"|"weakened"|"invalid"|"uncertain", thesis:string, changes:string[], risks:string[], watch_plan:[{condition:string,response:string}], evidence_ids:string[]}], limitations:string[]}。每个原标的恰好一项；每项引用 context.review.evidence 中对应股票的 id。不改原建议，不给保证收益；数据缺失、少于20根日K或最后日K距评估日超过7个自然日，必须 uncertain。通用量价指标不能替代原策略全部条件：原策略依赖的条件、数据或窗口无法验证时必须 uncertain 并解释缺项，不宣称已重新执行原脚本。';
export function checkReviewAnalysis(result:any,packet:any){
 const strings=(v:any)=>Array.isArray(v)&&v.every(x=>typeof x==='string'&&x.length<=4000);
 if(!result||typeof result.summary!=='string'||result.summary.length>12000||!strings(result.limitations)||!Array.isArray(result.stocks)||result.stocks.length!==packet.stocks.length)throw new ApiError('智能复盘须包含总结、逐标的分析及覆盖限制');
 const seen=new Set();for(const row of result.stocks){const original=packet.stocks.find((s:any)=>s.code===row.code);if(!original||seen.has(row.code))throw new ApiError('复盘只能覆盖原推荐标的，不能重复或新增股票');seen.add(row.code);
  if(!['valid','weakened','invalid','uncertain'].includes(row.verdict)||typeof row.thesis!=='string'||!strings(row.changes)||!strings(row.risks)||!strings(row.evidence_ids)||!Array.isArray(row.watch_plan)||row.watch_plan.length>10||row.watch_plan.some((p:any)=>typeof p?.condition!=='string'||typeof p?.response!=='string'))throw new ApiError('逐标的复盘格式不完整');
  const metrics=original.metrics;
  if((!metrics||metrics.bars<20||Date.parse(packet.as_of+'T00:00:00Z')-Date.parse(metrics.last_day+'T00:00:00Z')>7*86400000)&&row.verdict!=='uncertain')throw new ApiError('缺少行情、不足20根日K或日K超过7天未更新时，条件状态须为证据不足');
  const ids=packet.evidence.filter((e:any)=>e.code===row.code).map((e:any)=>e.id);if(original.metrics&&!row.evidence_ids.length||row.evidence_ids.some((id:string)=>!ids.includes(id)))throw new ApiError('分析必须引用该标的的真实证据编号');
 }
 return {summary:result.summary,stocks:result.stocks,limitations:[...new Set([...packet.limitations,...result.limitations])]};
}
