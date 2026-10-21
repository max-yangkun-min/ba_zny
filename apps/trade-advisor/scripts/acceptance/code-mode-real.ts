/** Opt-in real-model acceptance. Run only against a private database copy.
 * Uses the existing app owner's binding through the normal application runtime.
 * No token is printed, exported, or accepted on the command line.
 */
import {writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {BladeClient} from '@blade-hq/agent-client';
import {Store} from '../../server/store.js';
import {V2Store} from '../../server/v2-store.js';
import {StrategyService} from '../../server/strategies/service.js';
import {ResearchService} from '../../server/research/service.js';
import {MarketService} from '../../server/market/service.js';
import {ResearchRuntime} from '../../server/ba/runtime.js';

const [directory,output]=process.argv.slice(2);
if(!directory||!output)throw new Error('Usage: code-mode-real.mjs PRIVATE_COPY_DIRECTORY PRIVATE_REPORT_PATH');
const store=new Store(directory),auth=new V2Store(store,directory);
const bindings=store.db.prepare('SELECT owner FROM v2_bindings').all() as {owner:string}[];
if(bindings.length!==1)throw new Error('Acceptance requires exactly one explicitly authorized application owner');
const owner=bindings[0].owner,binding=auth.binding(owner);
const client=new BladeClient({baseUrl:binding.url,token:auth.decrypt(binding.token),tokenStorage:'memory'});
const strategies=new StrategyService(store,directory),research=new ResearchService(store,strategies),market=new MarketService(store,directory,[]);
const runtime=new ResearchRuntime(store,auth,research,strategies,market,id=>{if(id!==owner)throw new Error('Wrong owner');return client;});
const report:Record<string,any>={at:new Date().toISOString(),kind:'real-model, private app database copy; no market calls; no browser evidence',baseUrl:binding.url,model:'deepseek-4.1-flash',events:[]};
let runId:string|undefined;
try{
  const catalog=await client.models.list();
  report.modelDirectory={default:catalog.default,models:catalog.models.map(m=>({id:m.id,label:m.label})),unavailableModelIds:catalog.unavailableModelIds||[],unavailableProviderIds:catalog.unavailableProviderIds||[]};
  const draft=await strategies.save(owner,{files:[{path:'SKILL.md',content:`---
name: code-mode-acceptance
description: 本轮只验证真实 TypeScript 诊断、自主纠错与应用正式交付。
---
# 当前验收任务
先原样调用 code_mode_run 执行此错误程序，不要提前修正，不使用 force：
\`const sample: number = "21"; text(sample * 2);\`
收到实际工具诊断后，由你自行分析、修改并重试，使程序输出数值42。不要询问用户修正代码。
不要读取行情、不要创建观察或发布策略。必须保存错误诊断和修正理由，通过 send_user_message 发布发现，save_artifact 保存简短Markdown报告，submit_research 正式交付 outcome=analysis。
测试脚本不会提供修正代码。必须真正运行错误和修正后的程序，不能只口述结果。`},{path:'strategy.json',content:JSON.stringify({format:1,name:'BA自主纠错真实验收',description:'只验证代码诊断与真实应用工具',conditions:[],dataRequirements:[],flow:['错误程序','自主修正','正式交付'],inputSchema:{type:'object'},deliveries:['markdown']})}],requestId:'acceptance-draft-'+randomUUID()});
  const run=await runtime.enqueue(owner,{versionId:draft.id,input:{},kind:'trial',model:report.model,requestId:'acceptance-run-'+randomUUID()});runId=run.id;report.researchId=run.id;
  runtime.start();const deadline=Date.now()+300000;let session:any;let last=0;
  while(Date.now()<deadline){
    const r=research.get(owner,run.id);report.run=r;
    if(r.sessionId&&!session){session=await client.hub.connect(r.sessionId);report.sessionId=r.sessionId;}
    const events=runtime.journal.events(run.id,last);if(events.length){report.events.push(...events);last=events.at(-1).sequence;}
    if(session){const state=session.getState();report.turns=state.turns.map((t:any)=>({role:t.role,sequence:t.sequence,status:t.status,text:t.text,tool_calls:t.tool_calls}));}
    if(!['queued','running'].includes(r.status))break;
    await new Promise(resolve=>setTimeout(resolve,1000));
  }
  const current=research.get(owner,run.id);if(['queued','running'].includes(current.status)){runtime.cancel(owner,run.id);report.timedOut=true;}
  report.run=research.get(owner,run.id);report.messages=research.messages(owner,run.id);report.quota=auth.quota(owner);report.sourceIdLength=runtime.journal.get(run.id).providerId.length;
}catch(error){report.error=error instanceof Error?error.message:'Real acceptance failed';process.exitCode=1;}
finally{
  if(runId&&['queued','running'].includes(research.get(owner,runId).status))runtime.cancel(owner,runId);
  await runtime.close();client.hub.disposeAll();client.hub.disconnect();await market.close();store.close();
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{mode:0o600});
}
console.log(JSON.stringify({status:report.run?.status||'failed',sourceIdLength:report.sourceIdLength,hasSession:!!report.sessionId,error:report.error||report.run?.error||null}));
