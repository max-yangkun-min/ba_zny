import {ApiError} from '../store.js';
import {MARKET_CAPABILITIES,type MarketQuery,type Json} from '../../shared/market.js';
const validDate=(value:unknown)=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
export function securityCode(value:unknown){
  if(typeof value!=='string')throw new ApiError('证券代码无效',422);
  const text=value.trim().toUpperCase();
  if(/^\d{6}\.(SH|SZ|BJ)$/.test(text))return text;
  if(!/^\d{6}$/.test(text))throw new ApiError('请输入六位证券代码及市场',422);
  return text+'.'+(text.startsWith('92')||/^[48]/.test(text)?'BJ':/^[569]/.test(text)?'SH':'SZ');
}
export function marketQuery(input:unknown):MarketQuery{
  const v=input as Partial<MarketQuery>;
  if(!v||typeof v!=='object'||Array.isArray(v)||!MARKET_CAPABILITIES.includes(v.capability!)||!['tdx','baostock','cninfo','tencent','sw','sse'].includes(v.source!))throw new ApiError('请选择明确的数据能力和来源',422);
  if(Object.keys(v).some(k=>!['capability','source','params','asOf'].includes(k)))throw new ApiError('市场请求包含未知字段',422);
  const params=v.params||{};
  if(typeof params!=='object'||Array.isArray(params)||JSON.stringify(params).length>16000)throw new ApiError('市场参数无效或过大',422);
  const p:Record<string,Json>={};
  const allowed:Record<string,string[]>={securities:['search','limit'],quotes:['codes'],daily:['codes','start','end','days'],minute:['code','date'],calendar:['start','end'],industries:[],members:['names'],announcements:['code','start','end'],news:['code','start','end'],financials:['code','start','end'],corporate_actions:['code','start','end']};
  if(Object.keys(params).some(k=>!allowed[v.capability!].includes(k)))throw new ApiError('该能力不接受这些查询参数',422);
  if(v.capability==='securities'){
    if(typeof params.search!=='string'||!params.search.trim()||params.search.length>64)throw new ApiError('请输入1至64字符证券代码或名称',422);
    if(params.limit!==undefined&&(!Number.isInteger(params.limit)||Number(params.limit)<1||Number(params.limit)>100))throw new ApiError('证券检索数量须为1至100',422);
    p.search=params.search.trim();p.limit=params.limit??20;
  }
  for(const key of ['start','end','date'])if(params[key]!==undefined){if(!validDate(params[key]))throw new ApiError('日期须为有效的 YYYY-MM-DD',422);p[key]=params[key];}
  if(p.start&&p.end&&p.start>p.end)throw new ApiError('开始日期不能晚于结束日期',422);
  if(params.code!==undefined)p.code=securityCode(params.code);
  if(params.codes!==undefined){if(!Array.isArray(params.codes)||!params.codes.length||params.codes.length>100)throw new ApiError('每批请选择1至100个证券',422);p.codes=[...new Set(params.codes.map(securityCode))].sort();}
  if(['daily','quotes'].includes(v.capability!)&&!p.codes)throw new ApiError('请选择证券列表',422);
  if(['minute','announcements','financials','corporate_actions'].includes(v.capability!)&&!p.code)throw new ApiError('请选择证券',422);
  if(params.days!==undefined){if(!Number.isInteger(params.days)||Number(params.days)<1||Number(params.days)>1000)throw new ApiError('日K根数须为1至1000',422);p.days=params.days;}
  if(params.names!==undefined){if(!Array.isArray(params.names)||!params.names.length||params.names.length>20||params.names.some(n=>typeof n!=='string'||!n.trim()||n.length>100))throw new ApiError('请选择1至20个有效行业',422);p.names=[...new Set(params.names as string[])].sort();}
  if(v.capability==='members'&&!p.names)throw new ApiError('请选择行业',422);
  if(v.asOf!==undefined&&(!/^\d{4}-\d{2}-\d{2}T/.test(v.asOf)||!Number.isFinite(Date.parse(v.asOf))))throw new ApiError('历史截点须包含日期、时间和时区',422);
  if(v.asOf!==undefined&&!/(Z|[+-]\d{2}:\d{2})$/.test(v.asOf))throw new ApiError('历史截点必须包含时区',422);
  return {capability:v.capability!,source:v.source!,params:p,...(v.asOf?{asOf:new Date(v.asOf).toISOString()}: {})};
}
export function stable(value:unknown):string{
  if(Array.isArray(value))return '['+value.map(stable).join(',')+']';
  if(value&&typeof value==='object')return '{'+Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+stable(v)).join(',')+'}';
  return JSON.stringify(value);
}
