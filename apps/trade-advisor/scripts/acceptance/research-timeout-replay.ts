/** Operator-only: the sole authorized owner's BA binding in a PRIVATE app copy.
 * Read-only saved real market evidence; no production writes or upstream requests.
 * Replayed market evidence is not a fresh quote or point-in-time validation.
 */
import {DatabaseSync} from 'node:sqlite';
import {readFile,writeFile,copyFile,mkdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createApp} from '../../server/index.js';
import type {MarketProvider,ProviderResult} from '../../providers/gateway.js';
import type {MarketDataset,MarketQuery} from '../../shared/market.js';

const [directoryArg,reportArg,archiveArg,...sourceIds]=process.argv.slice(2),directory=resolve(directoryArg||''),archive=resolve(archiveArg||'');
if(!directoryArg||!reportArg||!archiveArg||!directory.includes('market-real-acceptance')||directory===archive)throw new Error('Requires private acceptance directory and read-only archive root');
const db=new DatabaseSync(join(directory,'trade-advisor.sqlite'),{readOnly:true});
const bindings=db.prepare('SELECT owner FROM v2_bindings').all() as {owner:string}[];
if(bindings.length!==1)throw new Error('Requires exactly one explicitly authorized binding');
const owner=bindings[0].owner;
if(db.prepare("SELECT 1 FROM research_runs WHERE json_extract(body,'$.status') IN ('queued','running')").get())throw new Error('Private snapshot contains active work; take a fresh idle snapshot');
if(!sourceIds.length||sourceIds.length>3)throw new Error('Provide one to three source research IDs');
const originals=sourceIds.map(id=>{
 const row=db.prepare('SELECT body FROM research_runs WHERE id=? AND owner=?').get(id,owner) as any;if(!row)throw new Error('Source research ownership mismatch');return JSON.parse(row.body);
});
const metadata=(db.prepare('SELECT body,file_hash FROM research_datasets WHERE owner=? ORDER BY created DESC').all(owner) as any[]).map(r=>({data:JSON.parse(r.body) as MarketDataset,hash:r.file_hash}));db.close();
const reused=new Set<string>(),calls:Record<string,number>={};
async function query(q:MarketQuery):Promise<ProviderResult>{
 calls[q.source+':'+q.capability]=(calls[q.source+':'+q.capability]||0)+1;
 const codes=Array.isArray(q.params.codes)?q.params.codes as string[]:[],rows=new Map<string,any>(),matches:MarketDataset[]=[];
 for(const item of metadata){
  const d=item.data,p=d.provenance.request.params;
  if(d.provenance.provider!==q.source||d.capability!==q.capability)continue;
  if(!Object.entries(q.params).every(([key,value])=>['codes','start','end'].includes(key)||JSON.stringify(p[key])===JSON.stringify(value)))continue;
  if(codes.length&&Array.isArray(p.codes)&&!p.codes.some(code=>codes.includes(String(code))))continue;
  const body=await readFile(join(archive,'research/datasets',owner,d.id+'.json'),'utf8');
  if(createHash('sha256').update(body).digest('hex')!==item.hash)throw new Error('Archive hash mismatch');
  const full=JSON.parse(body) as MarketDataset;let count=0;
  for(const row of full.rows){
   if(codes.length&&!codes.includes(String(row.code)))continue;
   const date=String(row.date||row.announcementDate||'');
   if(date&&((q.params.start&&date<String(q.params.start))||(q.params.end&&date>String(q.params.end))))continue;
   const key=q.capability==='daily'||q.capability==='calendar'?String(row.code||'')+':'+date:JSON.stringify(row);
   if(!rows.has(key)){rows.set(key,row);count++;}
  }
  if(count||!full.rows.length){matches.push(full);reused.add(d.id);}
 }
 const first=matches[0],provenance=first?.provenance;
 return {rows:[...rows.values()],source:(first?.source||q.source)+'（已保存真实资料回放）',marketTime:provenance?.marketTime||null,fetchedAt:provenance?.fetchedAt||new Date().toISOString(),adjustment:provenance?.adjustment||null,classification:provenance?.classification||null,classificationVersion:provenance?.classificationVersion||null,availableAt:provenance?.availableAt||null,availableAtEvidence:provenance?.availableAtEvidence||null,pointInTimeVerified:false,missing:first?first.missing:[{reason:'所请求范围未在隔离回放清单中保存；不发起新上游请求'}],sdkInvocations:0};
}
const providers:MarketProvider[]=[...new Set(metadata.map(m=>m.data.provenance.provider))].map(id=>({id:id as MarketQuery['source'],capabilities:[...new Set(metadata.filter(m=>m.data.provenance.provider===id).map(m=>m.data.capability))],query:(q:MarketQuery)=>query(q)}));
const state=await createApp(directory,{startWorkers:false,marketProviders:providers}),runs:string[]=[];
const mode=process.env.TRADE_TIMEOUT_REPLAY_KIND||'trial';
if(!['trial','review','backtest'].includes(mode))throw new Error('Unsupported acceptance task kind');
const report:any={at:new Date().toISOString(),mode:'real BA model + saved real market replay in private copy',productionWrites:false,upstreamRequests:0,tdxRequests:0,pointInTimeValidation:false,runs:[]};
try{
 for(const original of originals){
  if(mode==='backtest'){
   if(original.kind!=='backtest'||!original.cutoff||!original.datasetIds?.length||!original.backtestUniverse)throw new Error('Requires an existing frozen historical research');
   const target=join(directory,'research/datasets',owner);await mkdir(target,{recursive:true,mode:0o700});
   for(const id of original.datasetIds){if(!metadata.some(m=>m.data.id===id))throw new Error('Frozen dataset not owned');await copyFile(join(archive,'research/datasets',owner,id+'.json'),join(target,id+'.json'));}
  }
  const version=state.strategies.list(owner).filter(s=>s.strategyId===original.strategyVersionId?.split('-'+original.strategyHash)[0]||s.manifest.name===original.strategyName).sort((a,b)=>(b.version||0)-(a.version||0))[0];
  if(!version)throw new Error('Builtin not found');
  const run=await state.runtime.enqueue(owner,{versionId:mode==='review'?original.strategyVersionId:version.id,input:original.input,model:'deepseek-4.1-flash',kind:mode as 'trial'|'review'|'backtest',requestId:'timeout-replay-'+randomUUID()},undefined,mode==='review'?{review:{originalResearchId:original.id,asOf:new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'})}}:mode==='backtest'?{history:{cutoff:original.cutoff,datasetIds:original.datasetIds,decisionTable:original.decisionTable,backtestUniverse:original.backtestUniverse,dataMode:original.dataMode}}:{});runs.push(run.id);
 }
 state.runtime.start();const deadline=Date.now()+1250000;
 while(Date.now()<deadline){
  report.runs=runs.map(id=>{const r=state.research.get(owner,id);return {id,kind:r.kind,status:r.status,sessionId:r.sessionId,strategy:r.strategyName,version:r.strategyVersion,created:r.created,started:r.started,updated:r.updated,error:r.error,delivery:r.delivery,messages:state.research.messages(owner,id),events:state.runtime.journal.events(id,0)};});
  report.archiveDatasetIds=[...reused];report.adapterCalls=calls;
  await writeFile(reportArg,JSON.stringify(report,null,2),{mode:0o600});
  if(report.runs.every((r:any)=>!['queued','running'].includes(r.status)))break;
  await new Promise(r=>setTimeout(r,2000));
 }
 if(report.runs.some((r:any)=>r.status!=='completed'))process.exitCode=1;
}finally{
 for(const id of runs)if(['queued','running'].includes(state.research.get(owner,id).status))state.runtime.cancel(owner,id);
 await state.app.close();await writeFile(reportArg,JSON.stringify(report,null,2),{mode:0o600});
}
console.log(JSON.stringify(report.runs.map((r:any)=>({strategy:r.strategy,status:r.status,sessionId:r.sessionId,error:r.error,messages:r.messages.length}))));
