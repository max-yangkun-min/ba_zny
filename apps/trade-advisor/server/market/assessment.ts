import type {MarketDataset,MarketQuery} from '../../shared/market.js';
import type {CapabilityCheck} from '../../shared/market-health.js';
type Rule=(value:any)=>boolean;
const text:Rule=v=>typeof v==='string'&&v.trim().length>0,number:Rule=v=>typeof v==='number'&&Number.isFinite(v),positive:Rule=v=>number(v)&&v>0,nonnegative:Rule=v=>number(v)&&v>=0;
const day:Rule=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
const code:Rule=v=>typeof v==='string'&&/^\d{6}\.(SH|SZ|BJ)$/.test(v),url:Rule=v=>typeof v==='string'&&/^https?:\/\//.test(v);
export function assessDataset(d:MarketDataset):CapabilityCheck{
 const q=d.provenance.request;let rules:Record<string,Rule>;
 switch(d.capability){
  case 'securities':rules={code,name:text,status:text};break;
  case 'quotes':rules={code,name:text,last:positive,open:nonnegative,high:nonnegative,low:nonnegative,volume:nonnegative,amount:nonnegative};break;
  case 'daily':case 'minute':rules={code,date:d.capability==='daily'?day:v=>text(v)&&Number.isFinite(Date.parse(v)),open:positive,high:positive,low:positive,close:positive,volume:nonnegative,amount:nonnegative};break;
  case 'calendar':rules={date:day};break;
  case 'industries':rules={code:text,name:text,classification:v=>v===q.source};break;
  case 'members':rules={code,name:text,industry_code:text,industry_name:text,classification:v=>v===q.source};break;
  case 'news':case 'announcements':rules={id:text,title:text,url,publicationDate:day,...(d.capability==='announcements'?{code}:{})};break;
  case 'financials':rules=q.source==='baostock'?{code,reportPeriod:day,publicationDate:day,metrics:v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length>0&&Object.values(v).every(number)}:{code,id:text,title:text,url,publicationDate:day,reportPeriod:day};break;
  case 'corporate_actions':rules={id:text,code,exDate:day,type:v=>['cash_dividend','split','bonus','rights'].includes(v),availableAt:v=>text(v)&&Number.isFinite(Date.parse(v)),evidence:text};
   break;
 }
 const fields=Object.entries(rules),missing=fields.map(([field,valid])=>({field,count:d.rows.reduce((n,r)=>n+(valid(r[field])?0:1),0)})).filter(r=>r.count>0),total=d.rows.length*fields.length,valid=total-missing.reduce((n,r)=>n+r.count,0);
 const hasResponse=!!d.provenance.fetchedAt&&Number.isFinite(Date.parse(d.provenance.fetchedAt));
 const indexOnly=d.capability==='financials'&&q.source==='cninfo',rawActions=d.capability==='corporate_actions';
 return {key:d.capability,source:q.source,status:d.status,connection:hasResponse?(d.access.cache==='miss'?'response':'cached_response'):'unconfirmed',fields:{rate:total?Math.round(valid/total*10000)/100:null,rows:d.rows.length,valid,total,missing},business:!d.rows.length?'insufficient':d.status==='available'&&valid===total&&!indexOnly&&!rawActions?'available':'limited',historical:{status:'unverified',declaredVerified:d.coverage.historicalPointInTimeVerified,reason:'本次仅核验所选样本，未独立核对完整历史区间、当时成员及资料首次可得时间。'},checked_at:d.provenance.retrievedAt,datasetId:d.id,cache:d.access.cache,providerRequests:d.access.providerRequests,latency_ms:d.access.elapsedMs,returned:d.rows.length,marketTime:d.provenance.marketTime,fetchedAt:d.provenance.fetchedAt,request:q,reason:[...d.missing.map(m=>m.reason),...(indexOnly?['巨潮当前返回报告索引，不代表已取得完整财务数值。']:[]),...(rawActions?['公司行动需另核对类型、数值含义和付款/股份到账日期；字段存在不等于权益记账已准入。']:[])].join('；')};
}
