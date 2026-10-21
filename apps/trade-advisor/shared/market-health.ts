import type {MarketCapability,MarketQuery} from './market';
export type CapabilityCheck={
 key:MarketCapability;source:MarketQuery['source'];status:'available'|'partial'|'unavailable';
 connection:'response'|'cached_response'|'unconfirmed'|'not_connected'|'not_requested';
 fields:{rate:number|null;rows:number;valid:number;total:number;missing:{field:string;count:number}[]};
 business:'available'|'limited'|'insufficient'|'not_connected';
 historical:{status:'unverified';declaredVerified:boolean;reason:string};
 checked_at:string;datasetId?:string;cache?:string;providerRequests:number;latency_ms:number|null;
 returned:number;marketTime:string|null;fetchedAt:string|null;reason:string;request?:MarketQuery;
};
export const SOURCE_NAMES={tdx:'通达信',baostock:'BaoStock',tencent:'腾讯',sw:'申万',cninfo:'巨潮资讯',sse:'上交所公开新闻'};
export const CONNECTION_NAMES={response:'取得有效响应',cached_response:'复用已有响应',unconfirmed:'未取得有效响应',not_connected:'尚未接通',not_requested:'未发起查询'};
export const BUSINESS_NAMES={available:'样本可用',limited:'用途受限',insufficient:'资料不足',not_connected:'尚未接通'};
