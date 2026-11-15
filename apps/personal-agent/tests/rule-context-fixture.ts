// Called by the Go contract test: use production storage and rendering, then
// let BA's actual normalizeSendOptions validate the serialized contributions.
import {readFileSync} from 'node:fs';
import {Store} from '../server/store.js';
import {rulesContext, type Questionnaire} from '../server/connector-questionnaire.js';
import {DEFAULT_RULE_RESERVE, renderRuleContext} from '../server/rule-context.js';
import type {BladeClient} from '@blade-hq/agent-client';
const definition:Questionnaire=JSON.parse(readFileSync('../../builtin/connectors/feishu/guide.json','utf8'));
const client={connectors:{guide:async()=>({questionnaire:definition})}} as unknown as BladeClient;
const store=new Store(process.argv[2],{baUrl:'http://fixture.invalid'});
store.saveUser({id:'u',name:'User',avatar:null},'fixture');
try {
 const defaults=await rulesContext(store,'u',client);
 if(defaults.reduce((n,c)=>n+Buffer.byteLength(c.content),0)>DEFAULT_RULE_RESERVE)throw new Error('默认规则超出预留预算');
 const cases=[];
 for(const {text,source} of [{text:'a'.repeat(500),source:undefined},{text:'a'.repeat(500),source:'connector.builtin.feishu'},{text:'中'.repeat(500),source:'connector.builtin.feishu'}]) {
  store.run('DELETE FROM rules');
  while(true){try{store.addRule('u',text,source)}catch(error){if(!String(error).includes('规则总内容过长'))throw error;break}}
  const count=store.rules('u').length;
  const chunks=await rulesContext(store,'u',client);
  if(chunks.map(c=>c.content).join('\n').split(text).length-1!==count)throw new Error('规则丢失');
  cases.push({count,context_attachments:[{id:'pa:memory',label:'记忆',content:'保留其他来源'},...chunks]});
 }
 // The previously admitted maximum must also survive an upgrade without rewrite.
 store.run('DELETE FROM rules');
 for(let i=0;i<126;i++)store.run('INSERT INTO rules(id,owner,text,source,created_at,updated_at) VALUES(?,?,?,?,?,?)',String(i),'u','a'.repeat(500),null,String(i),String(i));
 const legacy=await rulesContext(store,'u',client);
 if(legacy.length<2 || renderRuleContext(store.rules('u')).length<2)throw new Error('未按完整条目拆分');
 cases.push({count:126,context_attachments:[{id:'pa:memory',label:'记忆',content:'保留其他来源'},...legacy]});
 store.run('DELETE FROM rules');
 const previous=Object.fromEntries(legacy.map(chunk=>[chunk.id,chunk.data ?? {}]));
 const shrunk=await rulesContext(store,'u',client,previous);
 if(shrunk.filter(c=>c.action==='remove').length!==legacy.length-1)throw new Error('未移除旧分片');
 cases.push({count:0,context_attachments:[{id:'pa:memory',label:'记忆',content:'保留其他来源'},...shrunk]});
 console.log(JSON.stringify(cases));
}finally{store.close()}
