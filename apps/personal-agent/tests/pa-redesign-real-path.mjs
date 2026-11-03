import { createTRPCClient, httpBatchLink } from '@trpc/client';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

const args=Object.fromEntries(process.argv.slice(2).filter(arg=>arg.startsWith('--')&&arg.includes('=')).map(arg=>{const at=arg.indexOf('=');return [arg.slice(2,at),arg.slice(at+1)];}));
const session=JSON.parse(readFileSync(args.session,'utf8'));
const output=resolve(args.output);mkdirSync(output,{recursive:true});
const api=createTRPCClient({links:[httpBatchLink({url:`${session.base}/api/trpc`,fetch:(input,init)=>{
 const headers=new Headers(init?.headers);headers.set('origin',session.base);headers.set('cookie',`pa_session=${session.cookie}`);
 return fetch(input,{...init,headers,signal:AbortSignal.timeout(60000)});
}})]});
// shortcut: This delivery harness targets ssh box; change the database path when testing elsewhere.
function runtime(){
 const python=`import sqlite3,json\ndb=sqlite3.connect('file:/opt/box-deploy/personal-agent/data/agent.ly.bladeai.com.cn/assistant.sqlite?mode=ro',uri=True);db.row_factory=sqlite3.Row\nowner=${JSON.stringify(session.owner)}\ndef rows(sql):return [dict(r) for r in db.execute(sql,(owner,))]\nprint(json.dumps({'commands':rows("SELECT c.id,c.created_at,c.conversation_id,c.kind,c.payload,c.status,r.activity_id,r.request_id,r.execution_id,r.status AS execution_status,r.task_id,r.output,r.reported FROM commands c LEFT JOIN activity_runs r ON r.command_id=c.id WHERE c.owner=? ORDER BY c.rowid"),'tasks':rows("SELECT * FROM tasks WHERE owner=?"),'conversations':rows("SELECT id,task_id,role,ba_id,status,error FROM conversations WHERE owner=?"),'messages':rows("SELECT sequence,id,role,content,delivery,reply_to FROM messages WHERE owner=? ORDER BY sequence"),'publications':rows("SELECT message_id,activity_id,command_id FROM activity_publications WHERE owner=?"),'memory':rows("SELECT * FROM user_memory WHERE owner=?"),'goals':rows("SELECT * FROM goals WHERE owner=?")},ensure_ascii=False))`;
 return JSON.parse(execFileSync('ssh',['box','python3 -'],{input:python,encoding:'utf8',maxBuffer:20*1024*1024}));
}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function send(content,options={}) {
 const requestId=randomUUID(),start=Date.now();
 await api.send.mutate({requestId,content,attachments:[],...options});
 console.log(JSON.stringify({event:'sent',requestId,content:content.slice(0,90)}));
 return {requestId,start,content};
}
async function settle(input,timeout=3600000){
 let last='';
 while(Date.now()-input.start<timeout){
  const state=runtime();
  const origin=state.commands.find(command=>JSON.parse(command.payload).messageId===input.requestId);
  const related=origin?state.commands.filter(command=>command.activity_id===origin.activity_id&&command.kind!=='fixture'):[];
  const pending=related.filter(command=>['pending','uncertain'].includes(command.status)||['pending','running','waiting_for_input'].includes(command.execution_status));
  const tasks=state.tasks.filter(task=>related.some(command=>command.task_id===task.id));
  const failed=related.filter(command=>command.status==='failed'||command.execution_status==='failed');
  const progress=JSON.stringify({origin:origin?.execution_status,pending:pending.map(c=>({kind:c.kind,status:c.execution_status??c.status})),tasks:tasks.map(t=>({title:t.title,status:t.status})),failed:failed.length});
  if(progress!==last){console.log(JSON.stringify({event:'progress',elapsedMs:Date.now()-input.start,state:JSON.parse(progress)}));last=progress;}
  if(origin?.execution_status==='failed'&&pending.length===0){
   writeFileSync(join(output,`${input.requestId}.json`),JSON.stringify({...input,durationMs:Date.now()-input.start,model:session.model,origin,related,tasks,state},null,2),{mode:0o600});
   throw new Error(`原输入执行失败：${input.requestId}；${origin.output}`);
  }
  if(origin?.execution_id&&['completed','steered','interrupted','resumed'].includes(origin.execution_status)&&pending.length===0&&tasks.every(task=>['succeeded','failed','stopped'].includes(task.status))){
   const evidence={...input,durationMs:Date.now()-input.start,model:session.model,origin,related,tasks,state};
   writeFileSync(join(output,`${input.requestId}.json`),JSON.stringify(evidence,null,2),{mode:0o600});
   assert.equal(failed.length,0,`执行失败，查看 ${input.requestId}.json`);
   console.log(JSON.stringify({event:'settled',requestId:input.requestId,durationMs:evidence.durationMs,messages:state.messages.slice(-4).map(m=>({role:m.role,content:m.content.slice(0,350)}))}));return evidence;
  }
  await sleep(2000);
 }
 throw new Error(`等待原请求结束超时：${input.requestId}`);
}
const scenario=args.case??'smoke';
if(scenario==='smoke'){
 const before=await api.snapshot.query();
 if(args.reset==='true')await api.reset.mutate({conversationId:before.conversations.find(c=>c.role==='main'||!c.taskId).id});
 const input=await send('你好，请只回复“PA 测试就绪”。');const result=await settle(input);
 assert.ok(result.state.messages.some(m=>m.role==='assistant'&&m.content.includes('PA 测试就绪')&&result.state.publications.some(p=>p.message_id===m.id&&p.activity_id===result.origin.activity_id)),'本条请求须实际发布，历史同文消息不能替代');
}
else if(scenario==='memory'){
 const cases=JSON.parse(readFileSync(new URL('../benchmarks/memory.json',import.meta.url)));
 const evidence={commit:args.commit,model:session.model.model,samples:[]};
 for(const test of cases){
  const before=runtime().memory[0]?.body??'';const input=await send(test.input);const result=await settle(input);
  const after=runtime().memory[0]?.body??'';const probe=await send('请用一句话说明现在回答报告时应该采用什么开头，不修改我的背景。');const checked=await settle(probe);
  const prepared=JSON.parse(checked.origin.payload).prepared;
  evidence.samples.push({id:test.id,requestId:JSON.parse(result.origin.payload).prepared.requestId,executionId:result.origin.execution_id,before,after,nextContext:prepared.options.contextAttachments.find(c=>c.id==='pa:user-memory').content,durationMs:result.durationMs,usage:'unavailable: BA payload API returned no payload records'});
  writeFileSync(join(output,'memory-benchmark.json'),JSON.stringify(evidence,null,2));
 }
}
else if(scenario.startsWith('mod-')){
 const test=JSON.parse(readFileSync(new URL('../benchmarks/mod.json',import.meta.url))).cases.find(c=>`mod-${c.id}`===scenario);assert.ok(test);
 const input=await send(test.input);const result=await settle(input);
 writeFileSync(join(output,`${scenario}-execution.json`),JSON.stringify({...result,case:test},null,2),{mode:0o600});
}
else if(scenario==='resume'){const origin=runtime().commands.find(command=>JSON.parse(command.payload).messageId===args.request);assert.ok(origin);const result=await settle({requestId:args.request,start:Date.parse(origin.created_at),content:JSON.parse(origin.payload).content});if(args['mod-case'])writeFileSync(join(output,`mod-${args['mod-case']}-execution.json`),JSON.stringify({...result,case:JSON.parse(readFileSync(new URL('../benchmarks/mod.json',import.meta.url))).cases.find(c=>c.id===args['mod-case'])},null,2),{mode:0o600});}
else if(scenario==='stop'){
 const until=Date.now()+180000;let task,before;
 while(Date.now()<until){before=runtime();task=before.tasks.find(t=>t.title.includes(args.match)&&t.status==='running'&&before.commands.some(c=>c.task_id===t.id&&c.execution_id&&c.execution_status==='running'));if(task)break;await sleep(1500);}assert.ok(task,'须先有真实运行中的 worker');
 await api.stopTask.mutate({taskId:task.id});let after;
 while(Date.now()<until){after=runtime();if(after.tasks.find(t=>t.id===task.id)?.status==='stopped')break;await sleep(1500);}assert.equal(after.tasks.find(t=>t.id===task.id)?.status,'stopped');assert.ok(after.commands.some(c=>c.task_id===task.id&&c.execution_id&&c.execution_status==='interrupted'));
 const ended=Date.now();while(Date.now()-ended<60000){after=runtime();assert.equal(after.tasks.filter(t=>t.instruction.includes('取消演练.md')).length,1,'停止后不得重新创建同一工作');await sleep(2000);}
 writeFileSync(join(output,'stop-evidence.json'),JSON.stringify({taskId:task.id,before,after,observedNoRetryMs:Date.now()-ended},null,2),{mode:0o600});console.log(JSON.stringify({stopped:task.id,observedNoRetryMs:Date.now()-ended}));
}
else if(scenario==='answer'){const state=await api.snapshot.query();const question=state.messages.find(message=>message.askUserQuestion?.status==='waiting');assert.ok(question);await api.answerQuestion.mutate({messageId:question.id,answer:{selections:{'0':[Number(args.answer??0)]},custom:{}}});console.log(JSON.stringify({answered:question.id,selection:Number(args.answer??0)}));}
else if(scenario==='send')await settle(await send(readFileSync(args.input,'utf8'),{...(args.goal?{goalId:args.goal}:{}),...(args.reply?{replyTo:args.reply}:{})}));
else if(scenario==='snapshot')writeFileSync(join(output,'snapshot.json'),JSON.stringify(await api.snapshot.query(),null,2),{mode:0o600});
else throw new Error(`未知场景 ${scenario}`);
if(args.playwright){
 const {chromium}=await import(pathToFileURL(resolve(args.playwright)).href);
 const browser=await chromium.launch({headless:true});
 try{const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.addCookies([{name:'pa_session',value:session.cookie,url:session.base,httpOnly:true,secure:true,sameSite:'Lax'}]);
 const page=await context.newPage();const errors=[];page.on('pageerror',error=>errors.push(String(error)));
 await page.goto(session.base,{waitUntil:'networkidle'});await page.screenshot({path:join(output,`${scenario}.png`),fullPage:true});
 assert.equal(errors.length,0,errors.join('\n'));await page.reload({waitUntil:'networkidle'});await page.screenshot({path:join(output,`${scenario}-reload.png`),fullPage:true});
 console.log(JSON.stringify({browser:'passed',url:page.url(),title:await page.title()}));
 }finally{await browser.close();}
}
