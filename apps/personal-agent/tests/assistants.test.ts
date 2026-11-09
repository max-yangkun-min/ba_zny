import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../server/store.js';
import {Engine} from '../server/engine.js';
import {createRouter} from '../server/router.js';
import {testConfig} from './support.js';

test('助理发送、历史、重试归属及移除与主会话隔离，改名保留 BA 身份',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pa-assistants-')),config=testConfig({dataDir:dir}),store=new Store(dir,config),engine=new Engine(store,config);
  engine.wake=()=>{};engine.blade.retire=async()=>{};
  try {
    store.saveUser({id:'alice',name:'Alice',avatar:null},'token');
    store.saveUser({id:'bob',name:'Bob',avatar:null},'token');
    const api=createRouter(engine).createCaller({owner:'alice',engine});
    const bob=createRouter(engine).createCaller({owner:'bob',engine});
    const a=await api.createAssistant({name:'小 P'}),b=await api.createAssistant({name:'小 Q'});
    const main={requestId:crypto.randomUUID(),content:'主会话私有内容'};
    const input={requestId:crypto.randomUUID(),content:'小 P 私有内容',conversationId:a.id};
    await api.send(main);await api.send(input);await api.send(input);
    await api.send({requestId:crypto.randomUUID(),content:'小 Q 私有内容',conversationId:b.id});
    store.insertMessage('alice','assistant','P 的答复',[],{source:a.id});
    assert.deepEqual(store.messages('alice').map(m=>m.content),[main.content]);
    assert.deepEqual(store.messages('alice',undefined,100,a.id).map(m=>m.content),[input.content,'P 的答复']);
    assert.equal(store.snapshot('alice',a.id).conversations.length,1);
    assert.equal(store.snapshot('alice').conversations.some(c=>c.role==='assistant'),false);
    assert.equal(store.ledger.summaries('alice').length,1);
    assert.equal(store.ledger.summaries('alice',0,100,'',a.id).length,1);
    await assert.rejects(api.send({...input,conversationId:b.id}),/改投/);
    await assert.rejects(api.send({...input,requestId:crypto.randomUUID(),conversationId:b.id,replyTo:input.requestId}),/当前对话/);
    await assert.rejects(bob.renameAssistant({id:a.id,name:'偷改'}),/找不到/);
    store.run('UPDATE conversations SET ba_id=? WHERE id=?','same-ba-session',a.id);
    await api.renameAssistant({id:a.id,name:'改名后的小 P'});
    assert.equal(store.conversation(a.id)?.ba_id,'same-ba-session');
    assert.equal(store.conversation(a.id)?.title,'改名后的小 P');
    await api.deleteAssistant({id:a.id});
    assert.equal(store.conversation(a.id),undefined);
    assert.deepEqual((await api.assistants()).map(c=>c.id),[b.id]);
    assert.deepEqual(store.messages('alice').map(m=>m.content),[main.content]);
    assert.equal(store.get<{n:number}>("SELECT count(*) n FROM activity_runs WHERE conversation_id=? AND status IN ('pending','running','waiting_for_input')",a.id)?.n,0);
    await assert.rejects(api.send({...input,requestId:crypto.randomUUID()}),/找不到/);
  }finally{engine.close();store.close();rmSync(dir,{recursive:true,force:true});}
});
