import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile,unlink,stat} from 'node:fs/promises';
import {join} from 'node:path';
import type {Store} from '../store.js';
import {ApiError} from '../store.js';
import {marketQuery,stable} from './contracts.js';
import {assessDataset} from './assessment.js';
import type {MarketProvider,ProviderResult} from '../../providers/gateway.js';
import {ProviderUnavailable} from '../../providers/gateway.js';
import {MARKET_CAPABILITIES,MARKET_NAMES,type MarketQuery,type MarketDataset,type MarketCapabilityInfo} from '../../shared/market.js';
const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
type Cached={result:ProviderResult|null;reason:string|null;sdkInvocations:number|null;providerRequests:number};
export type MarketActor={owner:string;credential:string;assertActive:()=>void;dataMode?:'snapshot-price';cutoff?:string;datasetIds?:string[];reviewDate?:string};
export class MarketService {
  private inflight=new Map<string,Promise<Cached>>();
  private gates=new Map<string,{active:number;waiting:Array<()=>void>}>();
  private evidenceCache=new Map<string,{signature:string;data:MarketDataset;bytes:number}>();
  private evidenceBytes=0;
  private revision=0;
  private closed=false;
  constructor(private store:Store,private directory:string,private providers:MarketProvider[],private clock=()=>Date.now()){
    store.db.exec(`CREATE TABLE IF NOT EXISTS research_market_verifications(owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,capability TEXT NOT NULL,source TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(owner,capability,source)); CREATE TABLE IF NOT EXISTS research_datasets(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,body TEXT NOT NULL,file_hash TEXT NOT NULL,created TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS research_datasets_owner ON research_datasets(owner,created);
      CREATE TABLE IF NOT EXISTS research_market_cache(key TEXT PRIMARY KEY,body TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS research_market_access(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,dataset_id TEXT NOT NULL REFERENCES research_datasets(id) ON DELETE CASCADE,body TEXT NOT NULL,created TEXT NOT NULL);`);
  }
  catalog(owner:string):MarketCapabilityInfo[]{const exists=this.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='research_market_verifications'").get();const latest=new Map<string,any>(exists?(this.store.db.prepare("SELECT capability,source,body FROM research_market_verifications WHERE owner=?").all(owner) as any[]).map(r=>[r.capability+":"+r.source,JSON.parse(r.body)]):[]);return MARKET_CAPABILITIES.map(capability=>({capability,name:MARKET_NAMES[capability],sources:(capability==='securities'?['baostock']:capability==='industries'||capability==='members'?['tdx','sw']:capability==='news'?['sse','tdx']:capability==='financials'?['cninfo','baostock']:capability==='announcements'||capability==='corporate_actions'?['cninfo','tdx']:capability==='daily'?['tdx','baostock','tencent']:capability==='calendar'?['tdx','baostock']:capability==='quotes'?['tdx']:['tdx']).map(id=>({id:id as MarketQuery['source'],verification:latest.get(capability+':'+id),name:({sse:'上交所公开新闻',tdx:'通达信',sw:'申万',cninfo:'巨潮资讯',baostock:'BaoStock',tencent:'腾讯'} as Record<string,string>)[id],state:this.providers.some(p=>p.id===id&&p.capabilities.includes(capability))?'requires_verification' as const:'not_connected' as const,historicalPointInTimeVerified:false,reason:this.providers.some(p=>p.id===id&&p.capabilities.includes(capability))?'已配置适配入口；实际可用性以本次查询与证据为准':'该能力的来源尚未接通，不以其他分类或来源替代'}))}));}
  invalidate(){this.revision++;this.store.db.exec('DELETE FROM research_market_cache');}
  async close(){this.closed=true;await Promise.allSettled([...this.inflight.values()]);this.evidenceCache.clear();this.evidenceBytes=0;}
  private active(actor:MarketActor){if(this.closed)throw new ApiError('市场服务正在关闭',503);actor.assertActive();const u=this.store.user(actor.owner);if(!u||u.disabled)throw new ApiError('账号已失效',401);}
  private async acquire(source:MarketQuery['source']){
    const key=source==='tdx'?'tdx':'public',limit=key==='tdx'?1:3;
    let gate=this.gates.get(key);
    if(!gate){gate={active:0,waiting:[]};this.gates.set(key,gate);}
    if(gate.active>=limit)await new Promise<void>(resolve=>gate!.waiting.push(resolve));
    else gate.active++;
    return ()=>{const next=gate!.waiting.shift();if(next)next();else if(--gate!.active===0)this.gates.delete(key);};
  }
  private async load(query:MarketQuery,credential:string):Promise<Cached>{
    const provider=this.providers.find(p=>p.id===query.source&&p.capabilities.includes(query.capability));
    if(!provider)return {result:null,reason:'所选来源尚未接通',sdkInvocations:0,providerRequests:0};
    if(query.asOf)return {result:null,reason:'所选来源尚未通过历史可得时点核验，本次不发起上游请求',sdkInvocations:0,providerRequests:0};
    // Native TDX stays serial; isolated free-provider processes share three slots.
    const release=await this.acquire(query.source);
    try{
      if(this.closed)return {result:null,reason:'市场服务正在关闭',sdkInvocations:0,providerRequests:0};
      const result=await provider.query(query,credential);
      if(Buffer.byteLength(JSON.stringify(result))>15*1024*1024)throw new ApiError('来源结果过大，请缩小查询范围',413);
      return {result,reason:null,sdkInvocations:result.sdkInvocations,providerRequests:1};
    }catch(error){return {result:null,reason:error instanceof ProviderUnavailable?error.message:'来源调用失败或数据契约不足；本次不自动重复请求，请检查能力健康状态',sdkInvocations:error instanceof ProviderUnavailable?0:null,providerRequests:1};}
    finally{release();}
  }
  async query(actor:MarketActor,input:unknown):Promise<MarketDataset>{
    this.active(actor);const query=marketQuery(input),began=this.clock();
    if(actor.reviewDate){
      const today=new Date(this.clock()).toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'}),cutoff=actor.reviewDate+'T23:59:59+08:00';
      if(query.params.end&&String(query.params.end)>actor.reviewDate||query.params.start&&String(query.params.start)>actor.reviewDate||query.asOf&&Date.parse(query.asOf)>Date.parse(cutoff))throw new ApiError('查询资料不能晚于本次复盘评估日',422);
      if(['daily','calendar','announcements','news','financials','corporate_actions'].includes(query.capability))query.params.end ||=actor.reviewDate;
      if(actor.reviewDate<today)query.asOf ||=cutoff;
    }
    const key=hash(stable([this.revision,query]));
    let cached:Cached|undefined;let cache:MarketDataset['access']['cache']='hit';
    if(actor.cutoff){
      if(query.asOf&&Date.parse(query.asOf)>Date.parse(actor.cutoff))throw new ApiError('查询时点晚于本次历史研究截点',422);
      query.asOf ||=actor.cutoff;cached=await this.archived(actor,query);
    }
    const row=this.store.db.prepare('SELECT body FROM research_market_cache WHERE key=? AND expires>?').get(key,this.clock()) as {body:string}|undefined;
    if(row&&!actor.cutoff)cached=JSON.parse(row.body);
    if(!cached){
      let pending=this.inflight.get(key);cache=pending?'coalesced':'miss';
      if(!pending){
        if(this.inflight.size>=100)throw new ApiError('取数队列已满，请稍后重试',429);
        const revision=this.revision;
        pending=this.load(query,actor.credential).then(result=>{if(!this.closed&&this.revision===revision){const ttl=!result.result?60000:query.capability==='quotes'?15000:['calendar','industries'].includes(query.capability)?86400000:60000;this.store.db.prepare('INSERT OR REPLACE INTO research_market_cache VALUES(?,?,?)').run(key,JSON.stringify(result),this.clock()+ttl);}return result;}).finally(()=>this.inflight.delete(key));
        this.inflight.set(key,pending);
      }
      cached=await pending;
    }
    this.active(actor);const result=cached.result,id=randomUUID(),at=new Date(this.clock()).toISOString();
    const dataset:MarketDataset={id,capability:query.capability,source:result?.source||query.source,status:!result||(!result.rows.length&&result.missing.length)?'unavailable':result.missing.length?'partial':'available',rows:result?.rows||[],provenance:{provider:query.source,marketTime:result?.marketTime||null,fetchedAt:result?.fetchedAt||null,retrievedAt:at,availableAt:result?.availableAt||null,availableAtEvidence:result?.availableAtEvidence||null,classification:result?.classification||null,classificationVersion:result?.classificationVersion||null,adjustment:result?.adjustment||null,units:['daily','minute','quotes'].includes(query.capability)?query.source==='tencent'?{price:'CNY'}:{price:'CNY',volume:'share',amount:'CNY'}:{},request:query},coverage:{returned:result?.rows.length||0,historicalPointInTimeVerified:result?.pointInTimeVerified||false},missing:result?.missing||[{reason:cached.reason!}],access:{cache,providerRequests:cache==='miss'?cached.providerRequests:0,sdkInvocations:cache==='miss'?cached.sdkInvocations:0,elapsedMs:this.clock()-began}};
    const body=JSON.stringify(dataset);if(Buffer.byteLength(body)>16*1024*1024)throw new ApiError('数据集超过16 MiB，请缩小区间或分批查询',413);
    const folder=join(this.directory,'research','datasets',actor.owner);await mkdir(folder,{recursive:true,mode:0o700});const filename=join(folder,id+'.json');
    await writeFile(filename,body,{mode:0o600,flag:'wx'});
    try{
      this.active(actor);this.store.db.exec('BEGIN IMMEDIATE');
      try{this.store.db.prepare('INSERT INTO research_datasets VALUES(?,?,?,?,?)').run(id,actor.owner,JSON.stringify({...dataset,rows:undefined}),hash(body),at);this.store.db.prepare('INSERT INTO research_market_access VALUES(?,?,?,?,?)').run(randomUUID(),actor.owner,id,JSON.stringify(dataset.access),at);if(!actor.cutoff&&!query.asOf){const check=assessDataset(dataset);if(!this.providers.some(p=>p.id===query.source&&p.capabilities.includes(query.capability))){check.connection='not_connected';check.business='not_connected';}this.store.db.prepare('INSERT OR REPLACE INTO research_market_verifications VALUES(?,?,?,?)').run(actor.owner,query.capability,query.source,JSON.stringify(check));}this.store.db.exec('COMMIT');}
      catch(error){this.store.db.exec('ROLLBACK');throw error;}
    }catch(error){await unlink(filename);throw error;}
    return dataset;
  }
  private async archived(actor:MarketActor,query:MarketQuery):Promise<Cached>{
    const cutoff=Math.min(Date.parse(actor.cutoff!),query.asOf?Date.parse(query.asOf):Infinity),rows:Record<string,any>[]=[],datasets:MarketDataset[]=[];
    if(!Number.isFinite(cutoff)||!actor.datasetIds?.length)return {result:null,reason:'历史研究没有冻结可读取的资料清单',providerRequests:0,sdkInvocations:0};
    for(const id of actor.datasetIds){
      this.active(actor);const metadata=this.store.db.prepare('SELECT body FROM research_datasets WHERE id=? AND owner=?').get(id,actor.owner) as {body:string}|undefined;
      if(!metadata)throw new ApiError('数据集不存在',404);
      const meta=JSON.parse(metadata.body);if(meta.capability!==query.capability||meta.provenance.provider!==query.source||(actor.dataMode!=='snapshot-price'&&!meta.coverage.historicalPointInTimeVerified)||(actor.dataMode==='snapshot-price'?!['available','partial'].includes(meta.status):meta.status!=='available'))continue;
      const d=await this.readDataset(actor,id);
      datasets.push(d);for(const row of d.rows){const available=row.availableAt||d.provenance.availableAt,proof=row.availableAtEvidence||d.provenance.availableAtEvidence;if(actor.dataMode!=='snapshot-price'&&(typeof available!=='string'||typeof proof!=='string'||!proof||!Number.isFinite(Date.parse(available))||Date.parse(available)>cutoff))continue;
        if(actor.dataMode==='snapshot-price'&&['announcements','news','financials'].includes(query.capability)&&(!row.publicationDate||String(row.publicationDate)>new Date(cutoff+8*3600000).toISOString().slice(0,10)))continue;
        const date=String(row.date||row.exDate||row.ex_date||'');if(query.params.start&&date<String(query.params.start)||query.params.end&&date>String(query.params.end))continue;
        if(['daily','minute','quotes'].includes(query.capability)&&date.slice(0,10)>new Date(cutoff+8*3600000).toISOString().slice(0,10))continue;
        const codes=query.params.codes as string[]|undefined;if(codes&&!codes.includes(String(row.code))||query.params.code&&row.code!==query.params.code)continue;
        if(query.params.names&&!(query.params.names as string[]).includes(String(row.industry_name))&&!(query.params.names as string[]).includes(String(row.industry_code)))continue;
        if(actor.dataMode!=='snapshot-price'&&query.capability==='members'&&(typeof row.effectiveFrom!=='string'||row.effectiveFrom>new Date(cutoff+8*3600000).toISOString().slice(0,10)||row.effectiveTo&&String(row.effectiveTo)<=new Date(cutoff+8*3600000).toISOString().slice(0,10)))continue;
        rows.push(row);
      }
    }
    if(!datasets.length)return {result:null,reason:'冻结资料中未找到来源、能力和历史可得证据均匹配的数据',providerRequests:0,sdkInvocations:0};
    const first=datasets[0],deduplicated=new Map<string,Record<string,any>>();for(const row of rows.sort((a,b)=>Date.parse(String(a.availableAt||first.provenance.availableAt))-Date.parse(String(b.availableAt||first.provenance.availableAt))))deduplicated.set(stable([row.code,row.date,row.industry_code,row.exDate||row.ex_date,row.type]),row);
    const result:ProviderResult={rows:structuredClone([...deduplicated.values()].sort((a,b)=>String(a.date||'').localeCompare(String(b.date||'')))),source:[...new Set(datasets.map(d=>d.source))].join(' / '),marketTime:new Date(cutoff).toISOString(),fetchedAt:first.provenance.fetchedAt!,adjustment:first.provenance.adjustment,classification:first.provenance.classification,classificationVersion:first.provenance.classificationVersion,availableAt:first.provenance.availableAt,availableAtEvidence:first.provenance.availableAtEvidence,pointInTimeVerified:actor.dataMode!=='snapshot-price',missing:actor.dataMode==='snapshot-price'?[{reason:'当前资料版本回看；按资料日期裁剪，不证明历史首次可得或当时行业成分'}]:rows.length?[]:[{reason:'截点前没有满足查询条件的记录；不据此推断无公司行动或无行业成员'}],sdkInvocations:0};
    return {result,reason:null,providerRequests:0,sdkInvocations:0};
  }
  async dataset(actor:MarketActor,id:string):Promise<MarketDataset>{
    return structuredClone(await this.readDataset(actor,id));
  }
  private async readDataset(actor:MarketActor,id:string):Promise<MarketDataset>{
    this.active(actor);const row=this.store.db.prepare('SELECT file_hash FROM research_datasets WHERE id=? AND owner=?').get(id,actor.owner) as {file_hash:string}|undefined;if(!row)throw new ApiError('数据集不存在',404);
    const filename=join(this.directory,'research','datasets',actor.owner,id+'.json'),signature=(s:Awaited<ReturnType<typeof stat>>)=>[row.file_hash,s.size,s.mtimeMs,s.ctimeMs,s.ino].join(':'),before=signature(await stat(filename));this.active(actor);
    const key=actor.owner+':'+id,cached=this.evidenceCache.get(key);
    if(cached?.signature===before){this.evidenceCache.delete(key);this.evidenceCache.set(key,cached);return cached.data;}
    if(cached){this.evidenceBytes-=cached.bytes;this.evidenceCache.delete(key);}
    const body=await readFile(filename,'utf8');this.active(actor);if(hash(body)!==row.file_hash||signature(await stat(filename))!==before)throw new ApiError('数据集证据校验失败',409);this.active(actor);
    const data=JSON.parse(body) as MarketDataset,bytes=Buffer.byteLength(body);
    const concurrent=this.evidenceCache.get(key);if(concurrent){this.evidenceBytes-=concurrent.bytes;this.evidenceCache.delete(key);}
    while(this.evidenceCache.size&&(this.evidenceBytes+bytes>32*1024*1024||this.evidenceCache.size>=16)){const oldest=this.evidenceCache.keys().next().value!;this.evidenceBytes-=this.evidenceCache.get(oldest)!.bytes;this.evidenceCache.delete(oldest);}
    if(bytes<=32*1024*1024){this.evidenceCache.set(key,{signature:before,data,bytes});this.evidenceBytes+=bytes;}return data;
  }
  async batch(actor:MarketActor,queries:unknown){if(!Array.isArray(queries)||!queries.length||queries.length>20)throw new ApiError('每批须为1至20项查询',422);const normalized=queries.map(marketQuery);return Promise.all(normalized.map(q=>this.query(actor,q)));}
}
