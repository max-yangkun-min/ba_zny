import {prepareSnapshotData} from './snapshot.js';
import {decisionDates,periodStart} from './schedule.js';
import type {MarketDataset} from '../../shared/market.js';
import type {BacktestRequest,CoverageIssue} from '../../shared/evaluation.js';
import type {HistoricalInput,HistoricalDecision} from './historical.js';
import type {CorporateAction,PortfolioBar,SecurityStatus} from './portfolio.js';

export const validDay=(v:unknown):v is string=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
const cutoff=(date:string)=>date+'T23:59:59+08:00';
export type HistoryPrepared={days:string[];issues:CoverageIssue[];members:Record<string,{codes:string[];knownAt:string}>;input:Omit<HistoricalInput,'decisions'>};
/** Only server-saved, hash-checked datasets reach this function. Provider proof is never a request flag. */
export function prepareHistoricalData(request:BacktestRequest,datasets:MarketDataset[]):HistoryPrepared{
  if(request.mode==='snapshot-price')return prepareSnapshotData(request,datasets);
  const issues:CoverageIssue[]=[],eligible=datasets.filter(d=>d.status==='available'&&d.coverage.historicalPointInTimeVerified);
  const add=(capability:string,reason:string,date?:string,code?:string)=>{if(issues.length<1000)issues.push({capability,reason,...(date?{date}:{}),...(code?{code}:{})});};
  const proof=(row:Record<string,any>,dataset:MarketDataset,at:string)=>{const time=row.availableAt||dataset.provenance.availableAt,evidence=row.availableAtEvidence||dataset.provenance.availableAtEvidence;return typeof evidence==='string'&&!!evidence&&typeof time==='string'&&/T.*(Z|[+-]\d{2}:\d{2})$/.test(time)&&Number.isFinite(Date.parse(time))&&Date.parse(time)<=Date.parse(at);};
  const calendar=eligible.filter(d=>d.capability==='calendar'&&validDay(d.provenance.request.params.start)&&validDay(d.provenance.request.params.end)&&String(d.provenance.request.params.start)<=periodStart(request.start,request.frequency||'daily')&&String(d.provenance.request.params.end)>=request.end);
  const fullCalendar=[...new Set(calendar.flatMap(d=>d.rows.filter(r=>validDay(r.date)&&proof(r,d,cutoff(String(r.date)))&&String(r.date)<=request.end).map(r=>String(r.date))))].sort();
  const days=fullCalendar.filter(date=>date>=request.start),decisions=decisionDates(fullCalendar,request.start,request.end,request.frequency);
  if(!calendar.length||!days.length)add('calendar','缺少请求区间已核验的交易日历及公开时点证据');
  const members:HistoryPrepared['members']={},wanted=new Set<string>(),bars:HistoricalInput['bars']={},actions:HistoricalInput['actions']={},statuses:NonNullable<HistoricalInput['statuses']>={};
  const membership=eligible.filter(d=>d.capability==='members'&&d.provenance.classification===request.scope.classification&&d.provenance.classificationVersion===request.scope.version);
  if(!membership.length)add('members','缺少同一分类体系、版本的历史行业成员及可得时点证据');
  for(const date of days){const codes=new Set<string>();let latest='';for(const industry of request.scope.industries){let found=false;
    for(const d of membership)for(const row of d.rows){if(row.industry_code!==industry||typeof row.code!=='string'||!/^\d{6}\.(SH|SZ)$/.test(row.code)||!validDay(row.effectiveFrom)||row.effectiveFrom>date||row.effectiveTo!==null&&row.effectiveTo!==undefined&&(!validDay(row.effectiveTo)||row.effectiveTo<=date)||!proof(row,d,cutoff(date)))continue;found=true;codes.add(row.code);const available=String(row.availableAt||d.provenance.availableAt);if(!latest||Date.parse(available)>Date.parse(latest))latest=available;}
    if(!found)add('members','该行业在决策截点没有带生效区间与可得证据的成员；不解释为行业为空',date,industry);
  }members[date]={codes:[...codes].sort(),knownAt:latest};for(const code of codes)wanted.add(code);}
  const priceDatasets=eligible.filter(d=>d.capability==='daily'&&d.provenance.adjustment==='none');
  const allCodes=new Set([...wanted,request.assumptions.benchmark]);
  for(const code of allCodes){const byDate=new Map<string,{row:Record<string,any>;available:string}>();
    for(const d of priceDatasets)for(const r of d.rows){const row=r as Record<string,any>;if(row.code!==code||!validDay(row.date)||!days.includes(row.date)||!proof(row,d,cutoff(row.date)))continue;const available=String(row.availableAt||d.provenance.availableAt),old=byDate.get(row.date);if(!old||Date.parse(old.available)<Date.parse(available))byDate.set(row.date,{row,available});}
    const firstNeeded=code===request.assumptions.benchmark?days[0]:days.find(date=>members[date].codes.includes(code));
    bars[code]=[];for(const date of days){if(firstNeeded&&date<firstNeeded)continue;const row=byDate.get(date)?.row;if(!row){add('daily','该交易日缺少未复权价格或当时可得证据',date,code);continue;}
      if(code!==request.assumptions.benchmark){
        if(!validDay(row.listedAt)||row.listedAt>date||row.delistedAt!==null&&!validDay(row.delistedAt)||!['0','1'].includes(String(row.tradestatus)))add('lifecycle','缺少已核验的上市/退出边界或当日交易状态',date,code);
        if(row.delistedAt&&row.delistedAt<=date&&!validDay(row.lastTradingDay))add('lifecycle','终止上市日期不能替代最后交易日',date,code);
        (statuses[date]??={})[code]={verified:true,suspended:String(row.tradestatus)==='0',delisted:!!row.delistedAt&&row.delistedAt<=date};
        if(!Number.isFinite(row.limit_up)||!Number.isFinite(row.limit_down))add('limits','缺少证券及日期对应的涨跌停价格，不能用统一百分比代替',date,code);
      }
      if(String(row.tradestatus)==='0'&&[row.open,row.close,row.high,row.low].some(v=>typeof v!=='number'||v<=0))continue;
      if(![row.open,row.close,row.high,row.low,row.volume].every(v=>typeof v==='number'&&Number.isFinite(v))||Math.min(row.open,row.close,row.high,row.low)<=0){add('daily','价格或成交量字段无效，未填补',date,code);continue;}
      bars[code].push({date,open:row.open,close:row.close,high:row.high,low:row.low,volume:row.volume,...(row.limit_up===undefined?{}:{limit_up:row.limit_up,limit_down:row.limit_down})});
    }
    if(code!==request.assumptions.benchmark){
      const d=eligible.find(d=>d.capability==='corporate_actions'&&d.provenance.request.params.code===code&&String(d.provenance.request.params.start)<=request.start&&String(d.provenance.request.params.end)>=request.end&&!!d.provenance.availableAtEvidence);
      if(!d)add('corporate_actions','缺少覆盖完整区间的公司行动及零事件覆盖证据',undefined,code);
      const events:CorporateAction[]=[];if(d)for(const r of d.rows){const row=r as unknown as CorporateAction;if(!validDay(row.exDate)||row.exDate<request.start||row.exDate>request.end)continue;if(row.verified!==true||!proof(r,d,row.exDate+'T09:30:00+08:00')){add('corporate_actions','公司行动未核验或公开时点晚于处理时点',row.exDate,code);continue;}events.push(row);}
      actions[code]={verified:!!d,start:request.start,end:request.end,events};
    }
  }
  const benchmark=bars[request.assumptions.benchmark]||[];delete bars[request.assumptions.benchmark];
  if(days.length&&!decisions.length)add('calendar','所选区间内没有符合决策频率的首个交易日，请调整区间');
  return {days:decisions,issues,members,input:{start:request.start,end:request.end,calendar:fullCalendar,frequency:request.frequency||'daily',assumptions:request.assumptions,initialCapital:request.initialCapital,slippageBps:request.slippageBps,bars,actions,benchmark,statuses}};
}
export function historicalDecision(date:string,context:HistoryPrepared['members'][string],picks:HistoricalDecision['picks']):HistoricalDecision{return {date,data_cutoff:cutoff(date),membership_known_at:context.knownAt,members:context.codes,picks,decision_at:cutoff(date)};}
