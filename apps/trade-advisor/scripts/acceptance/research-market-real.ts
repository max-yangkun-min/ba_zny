import {BladeClient} from '@blade-hq/agent-client';
/** Operator-only real BA + real provider acceptance, using the sole owner's existing binding
 * inside a private database copy. Credentials never enter arguments, reports or source files.
 * One BaoStock security, no TDX requests, no production writes. Browser evidence is separate.
 */
import {spawn} from 'node:child_process';
import {open,readFile,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createApp} from '../../server/index.js';
import {GatewayProvider,type MarketProvider} from '../../providers/gateway.js';
import type {MarketQuery} from '../../shared/market.js';

const [directoryArg,reportArg]=process.argv.slice(2),directory=resolve(directoryArg||''),output=resolve(reportArg||'');
if(!directoryArg||!reportArg||!directory.includes('market-real-acceptance')||directory==='/opt/trade-advisor/data')throw new Error('Requires a private market-real-acceptance directory and report path');
let gatewayOrigin='';
const providers:MarketProvider[]=[{id:'baostock',capabilities:['daily','calendar','securities'],query:(query:MarketQuery,credential:string)=>new GatewayProvider('baostock',['daily','calendar','securities'],gatewayOrigin).query(query,credential)}];
const state=await createApp(directory,{startWorkers:false,marketProviders:providers});
const owners=state.store.db.prepare('SELECT owner FROM v2_bindings').all() as {owner:string}[];
const report:any={at:new Date().toISOString(),mode:'real BA, real BaoStock, private app copy',productionWrites:false,tdxCalls:0,browserVerified:false,events:[]};
let client:BladeClient|undefined,session:any;let child:ReturnType<typeof spawn>|undefined,runId:string|undefined;const log=await open(output+'.gateway.log','w',0o600);
try{
  if(owners.length!==1)throw new Error('Requires exactly one explicitly authorized owner');
  const owner=owners[0].owner,binding=state.v2.store.binding(owner);client=new BladeClient({baseUrl:binding.url,token:state.v2.store.decrypt(binding.token),tokenStorage:'memory'});
  const origin=await state.app.listen({host:'127.0.0.1',port:0}),ready=join(directory,'gateway-ready-'+randomUUID()+'.json');
  child=spawn(process.env.TRADE_ADVISOR_PYTHON||'python3',[resolve('scripts/acceptance/data-live-gateway.py')],{env:{...process.env,TRADE_AUDIT_AUTH_ORIGIN:origin,TRADE_AUDIT_READY_FILE:ready,GAPUP_QUOTA_DB:join(directory,'audit-quota.sqlite')},stdio:['ignore',log.fd,log.fd]});
  for(let i=0;i<150;i++){try{gatewayOrigin='http://127.0.0.1:'+JSON.parse(await readFile(ready,'utf8')).port;break;}catch{if(child.exitCode!==null)throw new Error('Isolated gateway exited');await new Promise(r=>setTimeout(r,100));}}
  if(!gatewayOrigin)throw new Error('Isolated gateway timed out');
  const builtin=state.strategies.list(owner).filter(s=>s.source==='builtin'&&s.manifest.name==='趋势回踩观察').sort((a,b)=>(b.version||0)-(a.version||0))[0];
  const base=await state.strategies.get(owner,builtin.id);
  const files=base.files.map(f=>f.path==='SKILL.md'?{...f,content:f.content+`

## 本轮受控真实接线验收
本轮是真实历史价格样本研究，不是PIT回测，不核算收益，不发布观察。
只取 600000.SH，使用 market_daily 的 source=baostock、codes=["600000.SH"]、start=2025-04-01、end=2025-08-08。不传 asOf；本轮不声明当时可得性。
先通过 Code Mode TypeScript 获取真实日K，把结构化 rows 保留在程序变量中；调用本包 stdio MCP analyze 处理实际日K，再在 TS 中处理 Python 返回值。
Python 工具需要先 lazy_tool_search 发现实际 codeName 和 schema，不猜测 tools 名称，也不通过 Bash 运行Python代替MCP。
不得把日K全文打印到模型上下文，不通过模型手算代替Python。
真实工具返回数据不足时如实提交 insufficient_data，不制造样本。
保存候选表和简短报告，报告记录数据集ID、真实行数、TS取数耗时、Python计算耗时、显式摘要的UTF-8字节数、判断及限制。Python结果还需要在TS中形成最终表格行，不能直接口述完成。
通过 send_user_message 发布开始、计算完成和交付进展，通过 save_artifact 保存，再 submit_research 固定产物版本和 datasetIds。
`}:f);
  const draft=await state.strategies.save(owner,{files,requestId:'market-real-draft-'+randomUUID()});
  const run=await state.runtime.enqueue(owner,{versionId:draft.id,input:{securities:['600000.SH'],maxCandidates:1,pullbackPct:5,volumeRatio:0.8},model:'deepseek-4.1-flash',kind:'trial',requestId:'market-real-run-'+randomUUID()});runId=run.id;report.researchId=run.id;
  state.runtime.start();let after=0;const deadline=Date.now()+600000;
  while(Date.now()<deadline){const r=state.research.get(owner,run.id),events=state.runtime.journal.events(run.id,after);if(events.length){report.events.push(...events);after=events.at(-1).sequence;}if(r.sessionId&&!session)session=await client.hub.connect(r.sessionId);if(session)report.turns=session.getState().turns.map((t:any)=>({role:t.role,sequence:t.sequence,status:t.status,text:t.text,tool_calls:t.tool_calls}));if(!['queued','running'].includes(r.status))break;await new Promise(r=>setTimeout(r,1000));}
  let current=state.research.get(owner,run.id);if(['queued','running'].includes(current.status)){state.runtime.cancel(owner,run.id);report.timedOut=true;current=state.research.get(owner,run.id);}
  report.run=current;report.messages=state.research.messages(owner,run.id);report.artifacts=current.delivery?.artifacts.map(ref=>state.research.artifact(owner,run.id,ref.id,ref.revision))||[];
  report.datasets=current.delivery?.datasetIds.map(id=>{const row=state.store.db.prepare('SELECT body FROM research_datasets WHERE id=? AND owner=?').get(id,owner) as any;return row?JSON.parse(row.body):null;})||[];
  report.executions=state.runtime.journal.events(run.id,0);report.note='Completion does not itself prove the TS/Python chain: inspect BA program/tool history and saved evidence before marking acceptance passed.';
  if(current.status!=='completed')process.exitCode=1;
}catch(e){report.error=e instanceof Error?e.message:'Acceptance failed';process.exitCode=1;}
finally{
  if(runId&&owners.length===1&&['queued','running'].includes(state.research.get(owners[0].owner,runId).status))state.runtime.cancel(owners[0].owner,runId);
  client?.hub.disposeAll();client?.hub.disconnect();child?.kill();await state.app.close();await log.close();await writeFile(output,JSON.stringify(report,null,2)+'\n',{mode:0o600});
}
console.log(JSON.stringify({status:report.run?.status||'failed',sessionId:report.run?.sessionId||null,datasets:report.datasets?.length||0,artifactCount:report.artifacts?.length||0,error:report.error||report.run?.error||null}));
