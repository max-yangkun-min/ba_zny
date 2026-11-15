import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BladeClient } from '@blade-hq/agent-client';
import { Store } from '../server/store.js';
import { effectiveRules, rulesContext, FEISHU, type Questionnaire } from '../server/connector-questionnaire.js';
import { TEST_BA_URL } from './support.js';
const definition: Questionnaire = JSON.parse(readFileSync('../../builtin/connectors/feishu/guide.json', 'utf8'));
test('缺主题时使用默认值，覆盖按来源和主题匹配，不落库', async () => {
 const dir=mkdtempSync(join(tmpdir(),'pa-defaults-'));const store=new Store(dir,{baUrl:TEST_BA_URL});
 try {
  store.saveUser({id:'alice',name:'Alice',avatar:null},'token');
  assert.equal(definition.questions.length,5);
  assert.deepEqual(effectiveRules(store,'alice',definition).map(r=>r.text.split('：')[0]),['响应程度','回复风格','优先处理']);
  const client={connectors:{guide:async()=>({questionnaire:definition})}} as unknown as BladeClient;
  const [initial]=await rulesContext(store,'alice',client);
  assert.match(initial.content,/默认.*响应程度：积极/);assert.match(initial.content,/@我的消息都直接处理并回复/);
  assert.equal(store.rules('alice').length,0);
  store.addRule('alice','响应程度：用户自己的规则');
  store.addRule('alice','响应程度：消极；只收不回，在汇总里告诉我。',FEISHU);
  const [current]=await rulesContext(store,'alice',client);
  assert.doesNotMatch(current.content,/默认.*响应程度：积极/);assert.match(current.content,/只收不回/);
  assert.match(current.content,/默认.*回复风格/);assert.match(current.content,/没有任何规则时只收不动/);
  assert.equal(current.id,initial.id);assert.equal(current.update_format,'diff');assert.equal(store.rules('alice').length,2);
 } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

test('分片缩减显式撤销旧块，不撤销记忆等其他来源，重新增加可恢复',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'pa-chunks-'));const store=new Store(dir,{baUrl:TEST_BA_URL});
 try{
  store.saveUser({id:'alice',name:'Alice',avatar:null},'token');
  const client={connectors:{guide:async()=>({questionnaire:definition})}} as unknown as BladeClient;
  const chunks=await rulesContext(store,'alice',client,{'pa:connector-rules':{ruleChunk:true},'pa:connector-rules:2':{ruleChunk:true},'pa:user-memory':{}});
  assert.deepEqual(chunks.filter(c=>c.action==='remove').map(c=>c.id),['pa:connector-rules:2']);
  assert.equal(chunks[0].action,'restore');assert.deepEqual(chunks[0].data,{ruleChunk:true});
 }finally{store.close();rmSync(dir,{recursive:true,force:true})}
});
