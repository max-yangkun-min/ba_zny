/** Explicit small-sample real-source audit. No models, production users or jobs. */
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {open,readFile,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createApp} from '../../server/index.js';
import {GatewayProvider} from '../../providers/gateway.js';
import type {MarketProvider} from '../../providers/gateway.js';
import type {MarketQuery,MarketDataset} from '../../shared/market.js';

const [directoryArg,reportArg]=process.argv.slice(2);
if(!directoryArg||!reportArg)throw new Error('Usage: tsx data-live-audit.ts ISOLATED_DATA PRIVATE_REPORT');
const directory=resolve(directoryArg),reportFile=resolve(reportArg);
if(directory==='/opt/trade-advisor/data'||!directory.includes('api-live-audit'))throw new Error('Requires isolated audit directory');
let gatewayOrigin='';
const definitions:{id:MarketQuery['source'];capabilities:MarketProvider['capabilities']}[]=[{id:'tdx',capabilities:['quotes','daily','minute','calendar','industries','members','corporate_actions']},{id:'baostock',capabilities:['securities','daily','calendar','financials']},{id:'sse',capabilities:['news']},{id:'sw',capabilities:['industries','members']},{id:'tencent',capabilities:['daily']},{id:'cninfo',capabilities:['announcements','financials','corporate_actions']}];
const providers=definitions.map(d=>({...d,query:(q:MarketQuery,c:string)=>new GatewayProvider(d.id,d.capabilities,gatewayOrigin).query(q,c)}));
const state=await createApp(directory,{startWorkers:false,marketProviders:providers,clientFactory:()=>{throw new Error('Models disabled in data audit');}});
let child:ReturnType<typeof spawn>|undefined;const log=await open(reportFile+'.gateway.log','w',0o600);
const report:any={createdAt:new Date().toISOString(),mode:'isolated-real-http-real-providers',productionUsersChanged:false,productionJobsCreated:false,modelCalls:0,queries:[],isolation:[]};
try{
  if(!state.store.needsBootstrap())throw new Error('Audit data directory must start with a fresh app database');
  const password=randomBytes(24).toString('base64url');await state.store.bootstrap({username:'data_audit',password,secret:await readFile(state.store.secretFile,'utf8')});
  const login=await state.store.login('data_audit',password);const second=await state.store.createUser(login.record,{username:'audit_other',password});const other=await state.store.login(second.username,password);
  const appOrigin=await state.app.listen({host:'127.0.0.1',port:0});
  const ready=join(directory,'gateway-ready.json');
  child=spawn(process.env.TRADE_ADVISOR_PYTHON||'python3',[resolve('scripts/acceptance/data-live-gateway.py')],{env:{...process.env,TRADE_AUDIT_AUTH_ORIGIN:appOrigin,TRADE_AUDIT_READY_FILE:ready,GAPUP_QUOTA_DB:join(directory,'audit-quota.sqlite')},stdio:['ignore',log.fd,log.fd]});
  for(let i=0;i<150;i++){try{gatewayOrigin='http://127.0.0.1:'+JSON.parse(await readFile(ready,'utf8')).port;break;}catch{if(child.exitCode!==null)throw new Error('Gateway exited during startup');await new Promise(r=>setTimeout(r,100));}}
  if(!gatewayOrigin)throw new Error('Gateway startup timed out');
  const headers={Authorization:'Bearer '+login.token,'Content-Type':'application/json'};
  const request=async(path:string,body?:unknown,token=login.token)=>{const r=await fetch(appOrigin+path,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(95000)});return {status:r.status,body:await r.json()};};
  const metrics=async()=>{const r=await fetch(gatewayOrigin+'/audit/metrics',{headers,signal:AbortSignal.timeout(12000)});return (await r.json()).sdkInvocationsAcknowledged;};
  const catalog=(await request('/api/market/capabilities')).body;
  report.catalog=catalog;let industry='IT设备',swIndustry='801120.SI';const daily=new Map<string,MarketDataset>();
  async function probe(query:MarketQuery){
    const began=Date.now(),before=await metrics();let data:MarketDataset|undefined,status:number|null=null,error:string|null=null;
    try{const response=await request('/api/market/query',query);status=response.status;if(status===200)data=response.body;else error=String(response.body.error||'HTTP failure');}catch(e){error=e instanceof Error?e.message:'Request failed';}
    const after=await metrics();const result:any={query,datasetId:data?.id,httpStatus:status,status:data?.status||'request_failed',rows:data?.rows.length||0,elapsedMs:Date.now()-began,source:data?.source,provenance:data?.provenance,missing:data?.missing,error,sdkInvocationsAcknowledged:after-before,fieldNames:data?.rows[0]?Object.keys(data.rows[0]):[],sample:data?.rows.slice(0,1)};
    report.queries.push(result);
    if(data){
      if(query.capability==='daily')daily.set(query.source,data);
      if(query.capability==='industries'&&query.source==='sw'){const chosen=data.rows.find(r=>r.level===3)||data.rows[0];if(chosen)swIndustry=String(chosen.code);}
      if(query.capability==='industries'&&query.source==='tdx'){const chosen=data.rows.find(r=>r.name==='IT设备')||data.rows.find(r=>typeof r.name==='string');if(chosen)industry=String(chosen.name);}
      const replay=await request('/api/market/query',query);const cached=replay.body as MarketDataset;
      result.cacheVerified=replay.status===200&&cached.access.providerRequests===0&&cached.access.sdkInvocations===0&&JSON.stringify(cached.rows)===JSON.stringify(data.rows)&&cached.provenance.fetchedAt===data.provenance.fetchedAt;
      const foreign=await request('/api/market/datasets/'+data.id,undefined,other.token);report.isolation.push({capability:query.capability,source:query.source,foreignDatasetStatus:foreign.status});
    }
    await writeFile(reportFile,JSON.stringify(report,null,2),{mode:0o600});
    console.log(JSON.stringify({source:query.source,capability:query.capability,httpStatus:status,status:result.status,rows:result.rows,elapsedMs:result.elapsedMs,sdkInvocationsAcknowledged:result.sdkInvocationsAcknowledged}));
    return data;
  }
  const started=Date.now();let security:MarketDataset|undefined;
  for(const item of catalog)for(const source of item.sources){
    if(process.env.TRADE_AUDIT_ONLY_NEW==='1'&&!((source.id==='baostock'&&['securities','financials'].includes(item.capability))||source.id==='sw'||source.id==='sse'))continue;
    const capability=item.capability as MarketQuery['capability'];let params:MarketQuery['params']={};
    if(capability==='securities')params={search:'600000',limit:2};
    if(capability==='quotes')params={codes:['600000.SH']};
    if(capability==='daily')params={codes:['600000.SH'],start:'2025-08-01',end:'2025-08-08',...(source.id==='tdx'?{days:300}:{})};
    if(capability==='calendar')params={start:'2026-10-12',end:'2026-10-19'};
    if(capability==='minute')params={code:'600000.SH',date:'2026-10-19'};
    if(capability==='members')params={names:[source.id==='sw'?swIndustry:industry]};
    if(['announcements','financials','corporate_actions','news'].includes(capability))params={code:'600000.SH',start:'2025-08-01',end:capability==='corporate_actions'?'2025-08-08':'2025-08-31'};
    if(capability==='news'&&source.id==='sse')params={start:'2026-01-01',end:'2026-10-19'};
    const data=await probe({capability,source:source.id,params});if(capability==='securities')security=data;
  }
  if(security?.missing.some(m=>m.reason.includes('后台加载'))){await new Promise(r=>setTimeout(r,Math.max(0,125000-(Date.now()-started))));await probe({capability:'securities',source:'baostock',params:{search:'600000',limit:2}});}
  report.priceCrossCheck=['tdx','tencent'].filter(source=>daily.has('baostock')&&daily.has(source)).map(source=>{
    const baseline=new Map((daily.get('baostock')?.rows||[]).map(row=>[String(row.date),row]));let matchedDates=0;const differences:number[]=[];
    for(const row of daily.get(source)?.rows||[]){const other=baseline.get(String(row.date));if(!other)continue;matchedDates++;for(const field of ['open','high','low','close'])if(typeof row[field]==='number'&&typeof other[field]==='number')differences.push(Math.abs((row[field] as number)-(other[field] as number)));}
    const maximum=differences.length?Math.max(...differences):null;
    return {baseline:'baostock',compared:source,matchedDates,ohlcValues:differences.length,maxAbsoluteDifference:maximum,allWithinOneCent:maximum!==null&&differences.length===matchedDates*4&&maximum<=0.010001};
  });
  report.finishedAt=new Date().toISOString();report.sdkInvocationsAcknowledged=await metrics();report.quota={pending:state.v2.store.quota(login.record.id).pending,used:state.v2.store.quota(login.record.id).used};
  await writeFile(reportFile,JSON.stringify(report,null,2),{mode:0o600});
}finally{child?.kill('SIGTERM');if(child)await new Promise<void>(resolve=>{if(child!.exitCode!==null)return resolve();child!.once('exit',()=>resolve());setTimeout(()=>{child?.kill('SIGKILL');resolve();},5000).unref();});await state.app.close();await log.close();}
