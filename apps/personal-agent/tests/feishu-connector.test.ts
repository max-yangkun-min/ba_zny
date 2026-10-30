import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BladeClient, ConnectorAuthorization } from '@blade-hq/agent-client';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';
import { testConfig, TEST_BA_URL } from './support.js';

const partial = (): ConnectorAuthorization => ({
  phase: 'app_ready', connection_id: 'sw-connection', app_id:'app-current', push_identity:{platform:'feishu',connection_id:'sw-connection',app_id:'app-current'}, user_authorized: false, delivery_bound: false, enabled: false,
  capabilities: [{id:'bot_receive_p2p',name:'接收机器人私聊',identity:'bot',status:'available',scopes:[],description:'',limitations:[]}],
});
function setup(publicUrl = 'https://pa.example') {
  const dir = mkdtempSync(join(tmpdir(), 'pa-feishu-'));
  const store = new Store(dir, { baUrl: TEST_BA_URL });
  const engine = new Engine(store, testConfig({ dataDir: dir, publicUrl }));
  for (const owner of ['alice', 'bob']) store.saveUser({ id: owner, name: owner, avatar: null }, 'test-token');
  const calls: { owner: string; action: string; url?: string; options?: unknown }[] = [];
  engine.blade.client = owner => ({ connectors: {
    authorization: async () => partial(),
    authorize: async (_: string, action: string, url?: string, options?: unknown) => { calls.push({ owner, action, url, options }); return { ...partial(), delivery_bound: action === 'bind' }; },
    authorizationPlan: async (_: string, capabilities: string[]) => { calls.push({owner, action:'plan', options:{capabilities}}); return {capabilities:[],requested_scopes:[],blocked_capabilities:[]}; },
    diagnostics: async () => { calls.push({owner, action:'diagnostics'}); return {connection:partial(),audit_events:[]}; },
  } }) as unknown as BladeClient;
  return { engine, store, calls, caller: (owner?: string) => createRouter(engine).createCaller({ owner, engine }), close: async () => { await engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('飞书订阅绑定使用当前用户的专用推送令牌，与本人读取授权及 BA 启用独立', async () => {
  const s = setup();
  try {
    await assert.rejects(s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu', action: 'bind' }));
    const result = await s.caller('alice').authorizeDeviceConnector({name:'connector.builtin.feishu', action: 'bind' });
    assert.equal(result.phase, 'app_ready');
    assert.equal(result.user_authorized, false);
    assert.equal(result.delivery_bound, true);
    await s.caller('alice').authorizeDeviceConnector({name:'connector.builtin.feishu', action: 'bind' });
    await s.caller('bob').authorizeDeviceConnector({name:'connector.builtin.feishu', action: 'bind' });
    const bindings = s.calls.filter(item => item.action === 'bind');
    assert.equal(bindings.length, 3);
    assert.equal(bindings[0].url, bindings[1].url);
    assert.notEqual(bindings[0].url, bindings[2].url);
    assert.equal(bindings[0].url, `https://pa.example/api/push/${s.store.pushTokens('alice')[0].token}`);
    assert.equal(s.store.pushTokens('alice').length, 1);
    assert.equal(s.store.pushTokens('bob').length, 1);
  } finally { await s.close(); }
});

test('完成飞书授权不会隐式绑定 PA 或因 PA 配置缺失而整体失败', async () => {
  const s = setup('');
  try {
    const result = await s.caller('alice').authorizeDeviceConnector({name:'connector.builtin.feishu', action: 'finish', capabilities: ['bot_send'] });
    assert.equal(result.phase, 'app_ready');
    assert.deepEqual(s.calls, [{owner:'alice',action:'finish',url:undefined,options:{capabilities:['bot_send']}}]);
    assert.equal(s.store.pushTokens('alice').length, 0);
    await assert.rejects(s.caller('alice').authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'}), /PA 对外地址/);
    assert.equal(s.calls.length, 1);
  } finally { await s.close(); }
});

test('能力选择与取消只转交当前用户的授权尝试，计划和诊断沿同一身份读取', async () => {
  const s = setup();
  try {
    await s.caller('alice').authorizeDeviceConnector({name:'connector.builtin.feishu',action:'user',capabilities:['user_read_group'],attempt_id:'attempt-a'});
    await s.caller('alice').authorizeDeviceConnector({name:'connector.builtin.feishu',action:'cancel',attempt_id:'attempt-a'});
    await s.caller('bob').connectorAuthorizationPlan({name:'connector.builtin.feishu',capabilities:['bot_receive_p2p']});
    await s.caller('bob').connectorDiagnostics({name:'connector.builtin.feishu'});
    assert.deepEqual(s.calls.map(item => ({owner:item.owner,action:item.action,options:item.options})), [
      {owner:'alice',action:'user',options:{capabilities:['user_read_group'],attempt_id:'attempt-a'}},
      {owner:'alice',action:'cancel',options:{attempt_id:'attempt-a'}},
      {owner:'bob',action:'plan',options:{capabilities:['bot_receive_p2p']}},
      {owner:'bob',action:'diagnostics',options:undefined},
    ]);
    assert.equal(s.store.pushTokens('alice').length, 0);
    assert.equal(s.store.pushTokens('bob').length, 0);
  } finally { await s.close(); }
});

test('PA 订阅失败保留授权读取与后续重试入口', async () => {
  const s = setup();
  const normalClient = s.engine.blade.client;
  s.engine.blade.client = owner => {
    const client = normalClient(owner);
    client.connectors.authorize = async () => { throw new Error('SW subscription unavailable'); };
    return client;
  };
  try {
    await assert.rejects(s.caller('alice').authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'}));
    const current = await s.caller('alice').connectorDeviceAuthorization({name:'connector.builtin.feishu'});
    assert.equal(current.capabilities?.[0].status, 'available');
    assert.equal(current.user_authorized, false);
    assert.equal(s.store.pushTokens('alice').length, 1);
  } finally { await s.close(); }
});

test('统一授权与订阅暂停恢复透传，显式 finish 的 enable:false 不被丢弃', async () => {
 const s=setup();try{
  await s.caller('alice').authorizeDeviceConnector({name:'connector.builtin.feishu',action:'authorize',capabilities:['docs_read']});
  await s.caller('alice').authorizeDeviceConnector({name:'connector.builtin.feishu',action:'finish',capabilities:['docs_read'],enable:false});
  await s.caller('alice').authorizeDeviceConnector({name:'connector.builtin.feishu',action:'pause'});
  await s.caller('alice').authorizeDeviceConnector({name:'connector.builtin.feishu',action:'resume'});
  assert.deepEqual(s.calls.map(item=>item.action),['authorize','finish','pause','resume']);
  assert.deepEqual(s.calls[1].options,{capabilities:['docs_read'],enable:false});
  assert.ok(s.calls.every(item=>item.owner==='alice'));
 }finally{await s.close()}
});

test('移除只透传当前用户确认的旧连接，不创建订阅或隐式开始新授权', async () => {
 const s=setup();try{
  await assert.rejects(s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'remove',expected_connection_id:'sw-alice'}));
  await s.caller('alice').authorizeDeviceConnector({name:'connector.builtin.feishu',action:'remove',expected_connection_id:'sw-alice'});
  await s.caller('bob').authorizeDeviceConnector({name:'connector.builtin.feishu',action:'remove',expected_connection_id:'sw-bob'});
  assert.deepEqual(s.calls,[
   {owner:'alice',action:'remove',url:undefined,options:{expected_connection_id:'sw-alice'}},
   {owner:'bob',action:'remove',url:undefined,options:{expected_connection_id:'sw-bob'}},
  ]);
  assert.equal(s.store.pushTokens('alice').length,0);
  assert.equal(s.store.pushTokens('bob').length,0);
 }finally{await s.close()}
});
