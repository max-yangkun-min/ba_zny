import type {MarketQuery,MarketCapability,Json} from '../shared/market.js';
export type ProviderResult={rows:Record<string,Json>[];source:string;marketTime:string|null;fetchedAt:string;adjustment:string|null;classification:string|null;classificationVersion:string|null;availableAt:string|null;availableAtEvidence:string|null;pointInTimeVerified:boolean;missing:{code?:string;reason:string}[];sdkInvocations:number|null};
export interface MarketProvider {id:MarketQuery['source'];capabilities:readonly MarketCapability[];query(query:MarketQuery,credential:string):Promise<ProviderResult>}
export class ProviderUnavailable extends Error{
  constructor(code:'security_directory_warming'|'security_directory_unavailable'){
    super(code==='security_directory_warming'?'证券目录正在后台加载，首次可能需要约两分钟，请稍后重新检索':'证券目录加载失败，请稍后重试；未消耗通达信额度');
  }
}
export class GatewayProvider implements MarketProvider {
  constructor(public id:MarketQuery['source'],public capabilities:readonly MarketCapability[],private origin='http://127.0.0.1:8767'){}
  async query(query:MarketQuery,credential:string):Promise<ProviderResult>{
    const response=await fetch(this.origin+'/api/market/query',{method:'POST',headers:{Authorization:'Bearer '+credential,'Content-Type':'application/json'},body:JSON.stringify(query),signal:AbortSignal.timeout(query.source==='tdx'?30000:90000)});
    if(!response.ok){const error=await response.json().catch(()=>({}));if(query.capability==='securities'&&['security_directory_warming','security_directory_unavailable'].includes(error.code))throw new ProviderUnavailable(error.code);throw new Error('数据来源暂不可用；请查看来源连接和逐能力核验结果');}
    const result=await response.json() as ProviderResult;
    if(!Array.isArray(result.rows)||typeof result.source!=='string'||!result.source||!Number.isFinite(Date.parse(result.fetchedAt))||!Array.isArray(result.missing)||typeof result.pointInTimeVerified!=='boolean')throw new Error('供应商响应缺少数据或时点契约');
    return result;
  }
}
