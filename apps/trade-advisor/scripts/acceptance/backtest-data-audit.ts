/** Real providers, isolated identity, deterministic ledger; does not invoke BA. */
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {open,readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createApp} from '../../server/index.js';
import {GatewayProvider} from '../../providers/gateway.js';
import {calculateHistoricalPortfolio} from '../../server/evaluation/historical.js';
import {DEFAULT_ASSUMPTIONS} from '../../shared/v2.js';
const [directoryArg,reportArg]=process.argv.slice(2),directory=resolve(directoryArg||''),reportFile=resolve(reportArg||'');
if(!directory.includes('api-live-audit')||!reportArg)throw new Error('Requires isolated audit directory and report');
await mkdir(directory,{recursive:true,mode:0o700});let origin='';
const providers=[{id:'sw' as const,capabilities:['industries','members'] as const},{id:'baostock' as const,capabilities:['daily','calendar'] as const}].map(p=>({...p,query:(q:any,c:string)=>new GatewayProvider(p.id,p.capabilities,origin).query(q,c)}));
const state=await createApp(directory,{startWorkers:false,marketProviders:providers,clientFactory:()=>{throw new Error('Model access disabled');}});
const log=await open(reportFile+'.gateway.log','w',0o600);let child:ReturnType<typeof spawn>|undefined;
try{
  if(!state.store.needsBootstrap())throw new Error('Requires a fresh test database');
  const password=randomBytes(24).toString('base64url');await state.store.bootstrap({username:'backtest_audit',password,secret:await readFile(state.store.secretFile,'utf8')});
  const user=await state.store.login('backtest_audit',password);await state.store.createUser(user.record,{username:'other_audit',password});const other=await state.store.login('other_audit',password);
  const appOrigin=await state.app.listen({host:'127.0.0.1',port:0}),ready=join(directory,'gateway-ready.json');
  child=spawn(process.env.TRADE_ADVISOR_PYTHON||'python3',[resolve('scripts/acceptance/data-live-gateway.py')],{env:{...process.env,TRADE_AUDIT_AUTH_ORIGIN:appOrigin,TRADE_AUDIT_READY_FILE:ready,GAPUP_QUOTA_DB:join(directory,'quota.sqlite')},stdio:['ignore',log.fd,log.fd]});
  for(let i=0;i<150;i++){try{origin='http://127.0.0.1:'+JSON.parse(await readFile(ready,'utf8')).port;break;}catch{if(child.exitCode!==null)throw new Error('Gateway exited');await new Promise(r=>setTimeout(r,100));}}
  if(!origin)throw new Error('Gateway startup timed out');
  const request=async(path:string,body?:unknown,token=user.token)=>{const response=await fetch(appOrigin+path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+token,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(15000)});return {status:response.status,body:await response.json()};};
  const draft=await state.strategies.save(user.record.id,{files:[{path:'SKILL.md',content:'# 价格回测接口验收\n只验证真实价格与确定性核算，不代表模型策略有效性。'},{path:'strategy.json',content:JSON.stringify({format:1,name:'价格回测接口验收',description:'隔离测试',conditions:[],dataRequirements:[],flow:[],inputSchema:{type:'object'},deliveries:['table']})}]});
  const version=await state.strategies.publish(user.record.id,draft.id,draft.revision,'publish-audit-strategy');
  const began=Date.now(),initial=await request('/api/workspace/backtests/preflight',{mode:'snapshot-price',versionId:version.id,input:{},start:'2025-08-01',end:'2025-08-08',frequency:'daily',scope:{classification:'sw',version:'current-snapshot',industries:['850111.SI']},assumptions:DEFAULT_ASSUMPTIONS});
  let report=initial.body;const events:any[]=[];
  for(let i=0;report.status==='preparing'&&i<480;i++){await new Promise(r=>setTimeout(r,500));report=(await request('/api/workspace/backtests/preflight/'+initial.body.id)).body;if(events.at(-1)?.progress!==report.progress){events.push({at:new Date().toISOString(),progress:report.progress,status:report.status,datasets:report.datasetIds.length});console.log(JSON.stringify(events.at(-1)));}}
  const foreign=await request('/api/workspace/backtests/preflight/'+initial.body.id,undefined,other.token);
  const evidence:any={createdAt:new Date().toISOString(),mode:'isolated-real-market-preflight-deterministic-signals',modelCalls:0,productionChanged:false,ackStatus:initial.status,ackState:initial.body.status,elapsedMs:Date.now()-began,preflight:report,events,foreignPreflightStatus:foreign.status,quota:state.v2.store.quota(user.record.id)};
  if(report.ready){const row=state.store.db.prepare('SELECT prepared FROM research_backtest_preflights WHERE id=?').get(report.id) as any,prepared=JSON.parse(row.prepared);
    const chosen=prepared.members[prepared.days[0]].codes.find((c:string)=>prepared.input.bars[c]?.length===report.days.length);
    if(!chosen)throw new Error('No complete real-price sample for controlled ledger');
    const decisions=prepared.days.map((date:string,i:number)=>({date,decision_at:date+'T23:59:59+08:00',data_cutoff:date+'T23:59:59+08:00',members:prepared.members[date].codes,membership_known_at:prepared.members[date].knownAt,picks:i===0?[{code:chosen,action:'buy'}]:[]}));
    evidence.controlledSignal={code:chosen,note:'Explicit deterministic test signal, not model-generated research'};
    evidence.ledger=calculateHistoricalPortfolio({...prepared.input,decisions});
  }
  await writeFile(reportFile,JSON.stringify(evidence,null,2),{mode:0o600});
  if(!report.ready||foreign.status!==404||!evidence.ledger?.orders.some((o:any)=>o.status==='filled'))throw new Error('Real data or ledger audit incomplete; see private report');
  console.log(JSON.stringify({ready:true,days:report.days.length,datasets:report.datasetIds.length,orders:evidence.ledger.orders.length,modelCalls:0}));
}finally{child?.kill('SIGTERM');if(child)await new Promise<void>(r=>{if(child!.exitCode!==null)return r();child!.once('exit',()=>r());setTimeout(()=>{child?.kill('SIGKILL');r();},5000).unref();});await state.app.close();await log.close();}
