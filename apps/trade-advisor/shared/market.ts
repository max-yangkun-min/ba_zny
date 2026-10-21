import type {CapabilityCheck} from './market-health';
export const MARKET_CAPABILITIES = ['securities','quotes','daily','minute','calendar','industries','members','announcements','news','financials','corporate_actions'] as const;
export type MarketCapability = typeof MARKET_CAPABILITIES[number];
export type Json = null | boolean | number | string | Json[] | {[key:string]:Json};
export type MarketQuery = {capability:MarketCapability;source:'tdx'|'baostock'|'cninfo'|'tencent'|'sw'|'sse';params:Record<string,Json>;asOf?:string};
export type MarketDataset = {
  id:string;capability:MarketCapability;source:string;status:'available'|'partial'|'unavailable';rows:Record<string,Json>[];
  provenance:{provider:string;marketTime:string|null;fetchedAt:string|null;retrievedAt:string;availableAt:string|null;availableAtEvidence:string|null;classification:string|null;classificationVersion:string|null;adjustment:string|null;units:Record<string,string>;request:MarketQuery};
  coverage:{returned:number;historicalPointInTimeVerified:boolean};missing:{code?:string;reason:string}[];
  access:{cache:'hit'|'miss'|'coalesced';providerRequests:number;sdkInvocations:number|null;elapsedMs:number};
};
export type MarketCapabilityInfo = {capability:MarketCapability;name:string;sources:{id:MarketQuery['source'];name:string;state:'connected'|'requires_verification'|'not_connected';verification?:CapabilityCheck;historicalPointInTimeVerified:boolean;reason:string}[]};

export const MARKET_NAMES:Record<MarketCapability,string>={securities:'证券检索与身份',quotes:'证券报价',daily:'历史日K',minute:'分钟行情',calendar:'交易日历',industries:'行业目录',members:'行业成员',announcements:'公司公告',news:'新闻资讯',financials:'财务资料',corporate_actions:'公司行动'};
