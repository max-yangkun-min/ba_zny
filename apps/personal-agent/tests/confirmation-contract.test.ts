import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type ConversationRow } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { conversationTools } from '../server/tools.js';
import { testConfig } from './support.js';

// Contract/storage tests only: no model, OAuth, sandbox or end-to-end claim.
function setup() {
  const directory=mkdtempSync(join(tmpdir(),'pa-confirmation-contract-'));
  const config=testConfig({dataDir:directory});
  const store=new Store(directory,config);
  store.saveUser({id:'alice',name:'Alice',avatar:null},'token');
  const engine=new Engine(store,config);engine.wake=()=>{};
  const main=store.main('alice');
  const task=engine.delegation.delegate('alice',{title:'查看 GitHub 账号',instruction:'确认公开仓库数',requesterConversationId:main.id});
  const worker=store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?',task.id)!;
  // Inspect actual solution/configuration assembly without mocking BA calls.
  const runtime=engine.blade as unknown as {
    settings(c:ConversationRow):{disable_tools:string[]};
    solutionFiles():{path:string;content:string}[];
  };
  const files=runtime.solutionFiles();
  const prompt=(role:string)=>files.find(f=>f.path===`roles/${role}/AGENTS.md.j2`)!.content;
  return {store,engine,main,task,worker,runtime,prompt,close(){engine.close();store.close();rmSync(directory,{recursive:true,force:true});}};
}

const fields=['要做什么','对谁','范围多大','尚未执行'];
function pendingExample(prompt:string):{description:string;result:string;err_msg:string} {
  const block=prompt.match(/```json\s*\n([\s\S]*?)\n```/);
  assert.ok(block,'worker prompt must include an actionable submit_result pending-confirmation example');
  const value=JSON.parse(block[1]);
  assert.match(value.description,/待确认/);
  assert.match(value.err_msg,/^待确认/);
  for(const field of fields) assert.ok(value.result.includes(`${field}：`),`pending result must state ${field}`);
  return value;
}

test('main owns confirmation; worker keeps native questions disabled and has an explicit handoff contract',()=>{
  const s=setup();try {
    assert.ok(!s.runtime.settings(s.main).disable_tools.includes('builtin:AskUserQuestion'));
    assert.ok(s.runtime.settings(s.worker).disable_tools.includes('builtin:AskUserQuestion'));
    const main=s.prompt('main'),worker=s.prompt('worker');
    assert.match(main,/待确认/);
    assert.match(main,/err_msg/);
    assert.match(main,/append_task/);
    assert.match(main,/不能.*(?:完成|成功)/);
    assert.match(worker,/【先问用户】/);
    assert.match(worker,/submit_result/);
    assert.match(worker,/委派.*不(?:等于|代表).*确认/);
    assert.match(worker,/明确.*(?:同意|确认).*不重复/);
    for(const field of fields) assert.ok(main.includes(field),`main must know how to ask ${field}`);
    pendingExample(worker);
    const tools=conversationTools(s.engine,s.main);
    for(const name of ['delegate_task','append_task']) {
      const description=tools.find(t=>t.name===name)!.description;
      assert.ok(description);
      assert.match(description,/用户.*(?:原话|答复)/);
      assert.match(description,/(?:同意|确认).*范围/);
    }
    assert.match(main,/无需委派，自己用 send_user_message 回答/);
    assert.match(main,/静默结束只适用于无需回复的外部事件和重复回执/);
    assert.doesNotMatch(main,/直接回答/);
    assert.doesNotMatch(main,/是否需要工具/);
    const recordDesc=tools.find(t=>t.name==='record_activity')!.description ?? '';
    assert.doesNotMatch(recordDesc,/直接回答/);
    assert.doesNotMatch(recordDesc,/是否调用工具/);
    assert.match(recordDesc,/send_user_message/);
  }finally{s.close();}
});

test('pending submit_result reaches the real main ledger with all question details and resumes the original task',async()=>{
  const s=setup();try {
    const pending=pendingExample(s.prompt('worker'));
    assert.match(s.prompt('main'),/err_msg[^\n]*待确认/);
    const command=s.store.get<{id:string}>('SELECT id FROM commands WHERE conversation_id=?',s.worker.id)!;
    s.store.ledger.prepare(command.id,'worker-request');
    s.store.ledger.bind(s.worker.id,'worker-execution','worker-request');
    s.store.ledger.finish(command.id,'worker-execution',[{kind:'run_end',run_id:'worker-execution',status:'completed',output:'',structured_result:pending}]);
    // A terminal BA result fixture drives the existing real SQLite handoff, not a fake E2E.
    await (s.engine as unknown as {reconcile(c:ConversationRow,session:unknown,release:boolean):Promise<void>}).reconcile(s.worker,{getState:()=>({status:'completed'})},false);
    const reply=s.store.get<{id:string;owner:string;conversation_id:string;payload:string}>("SELECT * FROM commands WHERE kind='result'")!;
    assert.equal(reply.owner,'alice');assert.equal(reply.conversation_id,s.main.id);
    const attachment=JSON.parse(reply.payload).contextAttachments[0];
    assert.equal(attachment.data.taskId,s.task.id);
    assert.equal(attachment.data.commandId,command.id);
    assert.equal(attachment.data.executionId,'worker-execution');
    assert.notEqual(attachment.data.taskStatus,'succeeded','pending confirmation must not be a successful business completion');
    assert.ok(attachment.content.includes(pending.err_msg));
    for(const field of fields) assert.ok(attachment.content.includes(`${field}：`));
    const mainInput=s.store.command('alice',s.main.id,'user',{content:'同意读取当前 GitHub 账号的公开资料，仅用于确认公开仓库数'});
    s.store.ledger.prepare(mainInput,'confirmation-request');
    const source=s.store.ledger.bind(s.main.id,'confirmation-execution','confirmation-request');
    s.store.ledger.source.run(source,()=>s.engine.delegation.append('alice',s.task.id,'用户已同意读取当前 GitHub 账号的公开资料，仅用于确认公开仓库数；不含仓库写入'));
    const resumed=s.store.get<{payload:string}>('SELECT payload FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1',s.worker.id)!;
    assert.match(JSON.parse(resumed.payload).content,/用户已同意/);
    assert.equal(s.store.get<{task_id:string}>('SELECT task_id FROM conversations WHERE id=?',s.worker.id)?.task_id,s.task.id);
    assert.equal(s.store.all('SELECT id FROM tasks').length,1);
  }finally{s.close();}
});


test('hard approval card supersedes conversational permission and stays outside native question waiting',()=>{
 const s=setup();try{
  assert.match(s.prompt('worker'),/调用[^\n]*确认卡/);
  assert.match(s.prompt('main'),/普通[^\n]*同意[^\n]*不能[^\n]*批准/);
  assert.match(s.prompt('main'),/不[^\n]*原生提问[^\n]*重复/);
 }finally{s.close()}
});


test('platform owns approval cards; main delegates and worker calls instead of publishing Markdown permission requests',()=>{
 const s=setup();try {
  for(const role of ['main','worker']) {
   const prompt=s.prompt(role);
   assert.match(prompt,/是否需要确认由平台决定/);
   assert.match(prompt,/不要[^\n]*文字[^\n]*批准/);
   assert.match(prompt,/历史[^\n]*确认卡[^\n]*当前/);
  }
  const tools=conversationTools(s.engine,s.main);
  for(const name of ['delegate_task','append_task','send_user_message']) {
   const text=tools.find(t=>t.name===name)!.description!;
   assert.doesNotMatch(text,/已知需要确认的操作先向用户问清/);
   assert.match(text,/平台[^\n]*确认卡/);
   assert.match(text,/不要[^\n]*(?:文字|Markdown)[^\n]*批准/);
  }
 }finally{s.close()}
});
