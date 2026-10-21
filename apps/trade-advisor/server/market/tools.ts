import {MARKET_CAPABILITIES,MARKET_NAMES,type MarketCapability} from '../../shared/market.js';
import type {MarketActor,MarketService} from './service.js';

export type AppTool={name:string;description:string;inputSchema:Record<string,unknown>;outputSchema:Record<string,unknown>;handler:(input:Record<string,unknown>,context:{sessionId:string;signal:AbortSignal})=>Promise<{content:{type:'text';text:string}[];structuredContent:Record<string,unknown>}>};
const string={type:'string'},number={type:'number'},nullableNumber={type:['number','null']};
const dates={start:{type:'string',pattern:'^\\d{4}-\\d{2}-\\d{2}$'},end:{type:'string',pattern:'^\\d{4}-\\d{2}-\\d{2}$'}};
const codes={type:'array',minItems:1,maxItems:100,items:{type:'string',pattern:'^\\d{6}(\\.(SH|SZ|BJ))?$'}};
const object=(properties:Record<string,unknown>,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
const nullableString={type:['string','null']};
const documentRow=object({id:string,code:string,name:string,title:string,url:string,publicationDate:string,publishedAt:nullableString,publicationPrecision:string,firstPublishedAt:nullableString,reportPeriod:nullableString,isRevision:{type:'boolean'},documentKind:string,receiptSha256:string,observedAt:string});
const rows:Partial<Record<MarketCapability,Record<string,unknown>>>={
  announcements:documentRow,financials:documentRow,
  securities:object({code:string,name:string,listedAt:nullableString,delistedAt:nullableString,status:string}),
  daily:object({code:string,date:string,open:nullableNumber,high:nullableNumber,low:nullableNumber,close:nullableNumber,volume:nullableNumber,amount:nullableNumber}),
  minute:object({code:string,date:string,open:number,high:number,low:number,close:number,volume:number,amount:number}),
  quotes:object({code:string,name:string,last:number,open:number,high:number,low:number,volume:number,amount:number}),
  calendar:object({date:string}),industries:object({code:string,name:string,classification:string}),members:object({code:string,name:string,industry_code:string,industry_name:string,classification:string}),
};
function output(capability:MarketCapability){
  const row=rows[capability]||{type:'object',additionalProperties:true};
  // Source-specific extra fields are retained, while known fields stay typed.
  const item={...row,additionalProperties:true};
  return object({id:string,capability:{const:capability},source:string,status:{enum:['available','partial','unavailable']},rows:{type:'array',items:item},
    provenance:object({provider:string,marketTime:nullableString,fetchedAt:nullableString,retrievedAt:string,availableAt:nullableString,availableAtEvidence:nullableString,classification:nullableString,classificationVersion:nullableString,adjustment:nullableString,units:{type:'object',additionalProperties:string},request:{type:'object',additionalProperties:true}}),
    coverage:object({returned:number,historicalPointInTimeVerified:{type:'boolean'}}),missing:{type:'array',items:object({code:string,reason:string},['reason'])},
    access:object({cache:{enum:['hit','miss','coalesced']},providerRequests:number,sdkInvocations:{type:['integer','null']},elapsedMs:number})});
}
export function marketTools(service:MarketService,actor:(sessionId:string)=>MarketActor):AppTool[]{
  return MARKET_CAPABILITIES.map(capability=>{
    const fields:Record<string,unknown>={source:{type:'string',enum:['tdx','baostock','tencent','cninfo','sw','sse']},asOf:{type:'string',format:'date-time'}};
    const required=['source'];
    if(capability==='securities'){fields.search={type:'string',minLength:1,maxLength:64};fields.limit={type:'integer',minimum:1,maximum:100};required.push('search');}
    if(['quotes','daily'].includes(capability)){fields.codes=codes;required.push('codes');}
    if(['minute','announcements','news','financials','corporate_actions'].includes(capability)){fields.code=string;if(capability!=='news')required.push('code');}
    if(['daily','calendar','announcements','news','financials','corporate_actions'].includes(capability))Object.assign(fields,dates);
    if(capability==='minute')fields.date=dates.start;
    if(capability==='daily')fields.days={type:'integer',minimum:1,maximum:1000};
    if(capability==='members'){fields.names={type:'array',minItems:1,maxItems:20,items:string};required.push('names');}
    return {name:'market_'+capability,description:MARKET_NAMES[capability]+'。通过共用市场服务查询，保留来源、单位、市场与获取时点、缺失原因及请求计数。先查看能力目录；historicalPointInTimeVerified=false 不能用作历史准入证明。大批数据在 Code Mode 内处理，仅 text 必要摘要。',inputSchema:object(fields,required),outputSchema:output(capability),handler:async(input,context)=>{
      if(context.signal.aborted)throw context.signal.reason;
      const current=actor(context.sessionId),{source,asOf,...params}=input;
      const guard=current.assertActive;
      const data=await service.query({...current,assertActive:()=>{guard();if(context.signal.aborted)throw context.signal.reason;}},{capability,source,params,...(asOf?{asOf}:{})});
      return {content:[{type:'text' as const,text:JSON.stringify({datasetId:data.id,status:data.status,rows:data.coverage.returned})}],structuredContent:data as unknown as Record<string,unknown>};
    }};
  });
}
