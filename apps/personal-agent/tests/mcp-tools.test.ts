import { ownerToolSource, toolSource } from './support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAIN_TOOLS, WORKER_TOOLS, conversationTools } from '../server/tools.js';
import { Store, type ConversationRow } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { loadConfig } from '../server/config.js';
import { testConfig, TEST_BA_URL } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-mcp-tools-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'ba-token');
  const config = testConfig({ ...loadConfig(), dataDir: directory, publicUrl: 'http://localhost:5173', mcpUrl: 'http://localhost:3100' });
  const engine = new Engine(store, config);
  return { store, engine, cleanup: async () => { await engine.drain(); engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('主会话的工具与白名单完全一致', async () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    const names = conversationTools(s.engine, main).map(tool => tool.name).sort();
    assert.deepEqual(names, [...MAIN_TOOLS].sort());
  } finally { await s.cleanup(); }
});

test('任务会话仅暴露消息发布和停止自身定时任务', async () => {
  const s = setup();
  try {
    const task = s.engine.delegation.delegate('alice', { title: '任务', instruction: '执行' });
    const conversation = s.store.get<ConversationRow>(
      'SELECT * FROM conversations WHERE owner=? AND task_id=?', 'alice', task.id)!;
    const names = conversationTools(s.engine, conversation).map(tool => tool.name).sort();
    assert.deepEqual(names, [...WORKER_TOOLS].sort());
  } finally { await s.cleanup(); }
});

test('规则工具对主助手可见，对任务会话不可见', async () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    const mainNames = conversationTools(s.engine, main).map(tool => tool.name);
    for (const name of ['list_rules', 'add_rule', 'update_rule', 'delete_rule']) {
      assert.ok(mainNames.includes(name), `主会话应能看到 ${name}`);
    }

    const task = s.engine.delegation.delegate('alice', { title: '任务', instruction: '执行' });
    const conversation = s.store.get<ConversationRow>(
      'SELECT * FROM conversations WHERE owner=? AND task_id=?', 'alice', task.id)!;
    const workerNames = conversationTools(s.engine, conversation).map(tool => tool.name);
    assert.ok(!workerNames.includes('add_rule'));
    assert.ok(!workerNames.includes('delete_rule'));
  } finally { await s.cleanup(); }
});

test('推送接口工具列出已有地址并可新建，但不提供停用、重置或删除', async () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'main-ba', main.id);
    const conversation = s.store.conversation(main.id)!;
    const tools = new Map(conversationTools(s.engine, conversation).map(tool => [tool.name, tool]));
    const call = async (name: string, input: Record<string, unknown>) =>
      tools.get(name)!.handler(input as never, { sessionId: 'main-ba', ...ownerToolSource(s.store, main.id), signal: new AbortController().signal } as never);

    const created = s.store.createPushToken('alice', '默认推送');
    const listed = await call('list_push_endpoints', {});
    assert.deepEqual(listed.structuredContent, { endpoints: [{
      label: '默认推送', enabled: true, lastUsedAt: null, url: `http://localhost:5173/api/push/${created.token}`,
    }] });

    const before = s.store.all<{ kind: string }>('SELECT kind FROM events WHERE owner=?', 'alice').length;
    const added = await call('create_push_endpoint', { requestId: 'push-endpoint-001', label: '行情监控' });
    const kinds = s.store.all<{ kind: string }>('SELECT kind FROM events WHERE owner=? ORDER BY sequence DESC LIMIT 1', 'alice');
    assert.equal(s.store.all('SELECT kind FROM events WHERE owner=?', 'alice').length, before + 1);
    assert.equal(kinds[0].kind, 'push', '设置页打开时据此刷新推送地址列表');
    const endpoint = (added.structuredContent as any).endpoint;
    assert.equal(endpoint.label, '行情监控');
    assert.equal(s.store.pushTokenOwner(endpoint.url.split('/').pop()!)?.owner, 'alice');
    assert.equal(s.store.pushTokens('alice').length, 2);

    const again = await call('create_push_endpoint', { requestId: 'push-endpoint-001', label: '行情监控' });
    assert.deepEqual(again.structuredContent, added.structuredContent);
    assert.equal(s.store.pushTokens('alice').length, 2, '同一 requestId 重放不新建地址');

    // The address is a bearer credential; push_tokens.token_secret is encrypted
    // and a database copy without the key must not yield a usable URL.
    const secret = endpoint.url.split('/').pop();
    assert.equal(JSON.stringify(s.store.all('SELECT result FROM tool_receipts')).includes(secret), false, '回执不落明文凭据');
    // Reading addresses back must not persist them either, so what actually
    // reaches the debug trail is checked through the same redaction the engine
    // applies on write.
    const { redactPushUrls } = await import('../server/engine.js');
    const listedAgain = await call('list_push_endpoints', {});
    const persisted = JSON.stringify([
      s.store.all('SELECT result FROM tool_receipts'),
      listedAgain.content, listedAgain.structuredContent,
    ].map(value => redactPushUrls('list_push_endpoints', value)));
    assert.equal(persisted.includes(secret), false, '调试记录不落明文凭据');
    assert.equal(JSON.stringify(listedAgain.structuredContent).includes(secret), true, '模型仍能拿到真实地址');

    for (const name of ['rotate_push_endpoint', 'delete_push_endpoint', 'set_push_endpoint_enabled']) {
      assert.ok(!tools.has(name), `不应提供 ${name}`);
    }
  } finally { await s.cleanup(); }
});

test('推送接口工具不对任务会话开放', async () => {
  const s = setup();
  try {
    const task = s.engine.delegation.delegate('alice', { title: '任务', instruction: '执行' });
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE owner=? AND task_id=?', 'alice', task.id)!;
    const names = conversationTools(s.engine, worker).map(tool => tool.name);
    assert.ok(!names.includes('list_push_endpoints'));
    assert.ok(!names.includes('create_push_endpoint'));
  } finally { await s.cleanup(); }
});

test('推送地址不会以明文写进调试记录', async () => {
  const { redactPushUrls } = await import('../server/engine.js');
  const secret = 'https://pa.test/api/push/s3cr3t-token';
  assert.deepEqual(redactPushUrls('mcp_personal-assistant__list_push_endpoints',
    { endpoints: [{ label: '默认推送', enabled: true, url: secret }] }),
  { endpoints: [{ label: '默认推送', enabled: true, url: '[推送地址见设置-推送]' }] });
  // Other tools keep their results verbatim.
  assert.deepEqual(redactPushUrls('mcp_personal-assistant__goal_list', { url: secret }), { url: secret });
});

test('组织 Mod 通过对话工具发布和安装，保持权限、独立数据和重试幂等', async()=>{
  const s=setup();
  try{
    s.store.saveUser({id:'bob',name:'Bob',avatar:null},'bob-token');
    const org=s.store.organizations.create('alice','市场团队');
    const source=s.store.modData.create('alice','私有报价');
    s.store.run('INSERT INTO mod_records VALUES(?,?,?,?,?)',source.id,'live','items','private',JSON.stringify({amount:100}));
    const mod=s.store.mods.create('alice',{name:'报价台',theme:'light',layout:'columns',instances:[{id:crypto.randomUUID(),component:'notes',version:1,title:'报价',config:{},dataSource:source.id}]});
    const callFor=(owner:string)=>{const task=s.engine.delegation.delegate(owner,{title:'发布 Mod',instruction:'发布并安装组织 Mod'});const worker=s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?',task.id)!;s.store.run('UPDATE conversations SET ba_id=? WHERE id=?',owner+'-ba',worker.id);const tools=new Map(conversationTools(s.engine,s.store.conversation(worker.id)!).map(tool=>[tool.name,tool]));return async(name:string,input:Record<string,unknown>)=>tools.get(name)!.handler(input as never,{sessionId:owner+'-ba',...toolSource(s.store,worker.id),signal:new AbortController().signal} as never);};
    const alice=callFor('alice'),bob=callFor('bob');
    const old=s.store.mods.create('alice',{name:'旧验收',theme:'light',layout:'columns',instances:[]});s.store.mods.saveDraft('alice',old.id,1,old.config);s.store.mods.archive('alice',old.id,true);
    const visible=JSON.parse((await alice('mod_list',{})).content[0].text!);assert.deepEqual(visible.mods.map((m:{id:string})=>m.id),[mod.id]);assert.equal(visible.drafts.length,0);assert.equal(JSON.parse((await alice('mod_list',{includeArchived:true})).content[0].text!).mods.length,2);
    const recover={requestId:'restore-archived-001',modId:old.id,archived:false};const recovered=await alice('mod_archive',recover);assert.equal(recovered.isError,undefined);assert.equal(s.store.mods.get('alice',old.id).archived,false);assert.deepEqual((await alice('mod_archive',recover)).structuredContent,recovered.structuredContent);assert.equal((await bob('mod_archive',{...recover,requestId:'restore-foreign-001'})).isError,true);
    assert.deepEqual(JSON.parse(JSON.stringify((await alice('mod_organizations',{})).structuredContent)),{organizations:[{id:org.id,name:'市场团队',role:'admin'}]});
    assert.equal((await bob('mod_organizations',{organizationId:org.id})).isError,true);
    const input={requestId:'publish-market-001',organizationId:org.id,modId:mod.id};
    const first=await alice('mod_publish',input);assert.equal(first.isError,undefined);assert.deepEqual((await alice('mod_publish',input)).structuredContent,first.structuredContent);
    const publication=(first.structuredContent as {publication:{id:string}}).publication;
    assert.equal(s.store.organizations.publications('alice',org.id).length,1);
    s.store.organizations.accept('bob',s.store.organizations.invite('alice',org.id).token);
    const installation={requestId:'install-market-001',publicationId:publication.id};
    const installed=await bob('mod_install',installation);assert.equal(installed.isError,undefined);assert.deepEqual((await bob('mod_install',installation)).structuredContent,installed.structuredContent);
    const copy=(installed.structuredContent as {mod:{id:string;config:{instances:{dataSource:string}[]}}}).mod;
    assert.notEqual(copy.config.instances[0].dataSource,source.id);
    assert.deepEqual(Object.keys(s.store.modData.read('bob',copy.config.instances[0].dataSource).records),[]);
    assert.equal((await bob('mod_publish',{requestId:'not-admin-market',organizationId:org.id,modId:copy.id})).isError,true);
    s.store.organizations.membership('alice',org.id,'bob',null);
    assert.equal((await bob('mod_install',{...installation,requestId:'revoked-market-001'})).isError,true);
  }finally{await s.cleanup();}
});
