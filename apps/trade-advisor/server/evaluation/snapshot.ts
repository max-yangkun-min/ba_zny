import type {MarketDataset} from '../../shared/market.js';
import type {BacktestRequest} from '../../shared/evaluation.js';
import type {HistoryPrepared} from './coverage.js';
import {validDay} from './coverage.js';
import {decisionDates} from './schedule.js';

export const SNAPSHOT_LIMITATIONS=[
  '当前行业成分固定回看，未重建历史纳入、退出及退市全集，存在前视及幸存者偏差。',
  '使用供应商当前提供的未复权历史价格；不计分红、送转、配股及公司行动，价格跨除权日可能失真。',
  '未核验历史涨跌停价格时按当日价格区间和成交量模拟，不保证真实订单可成交。',
  '财务和外部资料可能为更正后的版本；只限制资料中的日期，不证明历史首次可得。',
];

export function prepareSnapshotData(request:BacktestRequest,datasets:MarketDataset[]):HistoryPrepared{
  const calendar=[...new Set(datasets.filter(d=>d.capability==='calendar').flatMap(d=>d.rows.map(r=>r.date).filter(validDay)))].sort();
  const days=calendar.filter(d=>d>=request.start&&d<=request.end);
  const codes=[...new Set(datasets.filter(d=>d.capability==='members'&&d.provenance.classification===request.scope.classification).flatMap(d=>d.rows.map(r=>r.code).filter((c):c is string=>typeof c==='string'&&/^\d{6}\.(SH|SZ)$/.test(c))))].sort();
  const prices=new Map<string,Map<string,Record<string,any>>>();
  for(const data of datasets.filter(d=>d.capability==='daily'&&d.provenance.adjustment==='none'))for(const row of data.rows){
    if(typeof row.code!=='string'||!validDay(row.date))continue;
    if(!prices.has(row.code))prices.set(row.code,new Map());prices.get(row.code)!.set(row.date,row);
  }
  const issues:HistoryPrepared['issues']=[],members:HistoryPrepared['members']={},bars:HistoryPrepared['input']['bars']={},statuses:NonNullable<HistoryPrepared['input']['statuses']>={};
  if(!days.length)issues.push({capability:'calendar',reason:'所选区间没有实际交易日历'});
  if(!codes.length)issues.push({capability:'members',reason:'所选当前行业没有取得成员，不以空行业代替'});
  const stamp=datasets.find(d=>d.capability==='members')?.provenance.fetchedAt||new Date().toISOString();
  for(const date of days)members[date]={codes:codes.filter(code=>prices.get(code)?.has(date)),knownAt:stamp};
  for(const code of [...codes,request.assumptions.benchmark]){
    const rows=[...(prices.get(code)?.values()||[])].filter(r=>r.date>=request.start&&r.date<=request.end);
    bars[code]=[];
    for(const row of rows){
      if(code!==request.assumptions.benchmark&&String(row.tradestatus)==='0'){
        (statuses[row.date]??={})[code]={verified:true,suspended:true};continue;
      }
      if(![row.open,row.high,row.low,row.close,row.volume].every(v=>typeof v==='number'&&Number.isFinite(v))||Math.min(row.open,row.high,row.low,row.close)<=0||row.volume<0){issues.push({capability:'daily',reason:'实际返回的价格或成交量字段无效',date:row.date,code});continue;}
      bars[code].push({date:row.date,open:row.open,close:row.close,high:row.high,low:row.low,volume:row.volume});
    }
  }
  const benchmark=bars[request.assumptions.benchmark]||[];delete bars[request.assumptions.benchmark];
  if(days.some(day=>!benchmark.some(bar=>bar.date===day)))issues.push({capability:'daily',reason:'基准价格未完整覆盖交易日',code:request.assumptions.benchmark});
  const decisions=decisionDates(calendar,request.start,request.end,request.frequency);
  if(!decisions.length)issues.push({capability:'calendar',reason:'区间内没有符合频率的决策日'});
  return {days:decisions,issues,members,input:{mode:'snapshot-price',limitations:SNAPSHOT_LIMITATIONS,start:request.start,end:request.end,calendar,frequency:request.frequency,assumptions:request.assumptions,initialCapital:request.initialCapital,slippageBps:request.slippageBps,bars,actions:{},benchmark,statuses}};
}
