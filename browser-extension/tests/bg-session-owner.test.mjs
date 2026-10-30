import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { normServerUrl } from '../src/bg/auth.js';

const background = await readFile(new URL('../background.js', import.meta.url), 'utf8');
const extract = name => {
  const match = background.match(new RegExp(`async function ${name}\\([^]*?\\n\\}`, 'm'));
  assert.ok(match, name);
  return match[0];
};

function fixture(owner = JSON.stringify(['https://ba.test', 'alice'])) {
  const storage = { assistantContextOwner: owner, bindings: { 1: 'alice-task' }, groupAssistantContexts: { 10: { groupId: 10, sessionId: 'alice-task', tabIds: [1] } }, tabToAssistantGroup: { 1: 10 } };
  const released = [];
  const chrome = {
    storage: {
      session: {
        get: async keys => Object.fromEntries(keys.filter(k => k in storage).map(k => [k, storage[k]])),
        set: async values => Object.assign(storage, values),
        remove: async keys => { for (const key of keys) delete storage[key]; },
      },
      local: { remove: async () => {} },
    },
    tabs: { query: async () => [{ id: 1 }] },
  };
  const runtime = new Function('chrome', 'normServerUrl', 'released', `
    let bindings={},groupAssistantContexts={},tabToAssistantGroup={};
    const botTaskPollers=new Map();
    const setControlPaused=()=>{},stopBotTaskPolling=()=>{},hideIndicators=async()=>{},disconnect=()=>{},notifySidePanelStateChanged=()=>{},syncBotOverlayForTab=async()=>{};
    const releaseControl=async ids=>released.push(...ids);
    const authRefreshCoordinator={invalidate(){}};
    const getConfig=async()=>({serverUrl:'https://ba.test',auth:null});
    const loadBindings=async()=>{bindings=(await chrome.storage.session.get(['bindings'])).bindings||{}};
    const loadGroupAssistantContexts=async()=>{const s=await chrome.storage.session.get(['groupAssistantContexts','tabToAssistantGroup']);groupAssistantContexts=s.groupAssistantContexts||{};tabToAssistantGroup=s.tabToAssistantGroup||{}};
    const saveBindings=async()=>chrome.storage.session.set({bindings});
    const saveGroupAssistantContexts=async()=>chrome.storage.session.set({groupAssistantContexts,tabToAssistantGroup});
    ${extract('clearServerScopedSessionState')}
    ${extract('reconcileAssistantContextOwner')}
    ${extract('logoutFromBA')}
    return {reconcileAssistantContextOwner,logoutFromBA};
  `)(chrome, normServerUrl, released);
  return { ...runtime, storage, released };
}

test('同一账号退出重登保留组与原任务；换账号清除旧绑定并允许新任务', async () => {
  const s = fixture();
  await s.logoutFromBA();
  assert.deepEqual(s.storage.bindings, {});
  assert.equal(s.storage.groupAssistantContexts[10].sessionId, 'alice-task');
  await s.reconcileAssistantContextOwner('https://ba.test/', 'alice');
  assert.equal(s.storage.groupAssistantContexts[10].sessionId, 'alice-task');
  await s.reconcileAssistantContextOwner('https://ba.test', 'bob');
  assert.equal(s.storage.groupAssistantContexts, undefined);
  assert.equal(s.storage.bindings, undefined);
  assert.ok(s.released.includes(1));
  s.storage.groupAssistantContexts = { 10: { sessionId: 'bob-task' } };
  s.storage.bindings = { 1: 'bob-task' };
  await s.reconcileAssistantContextOwner('https://ba.test', 'bob');
  assert.equal(s.storage.groupAssistantContexts[10].sessionId, 'bob-task');
  assert.equal(s.storage.bindings[1], 'bob-task');
});

test('更换服务地址清除原任务；无稳定身份不恢复未知归属的会话', async () => {
  const s = fixture();
  await s.reconcileAssistantContextOwner('https://other.test', 'alice');
  assert.equal(s.storage.groupAssistantContexts, undefined);
  assert.equal(s.storage.assistantContextOwner, JSON.stringify(['https://other.test', 'alice']));
  const unknown = fixture(undefined);
  delete unknown.storage.assistantContextOwner;
  await unknown.reconcileAssistantContextOwner('https://ba.test', undefined);
  assert.equal(unknown.storage.groupAssistantContexts, undefined);
  assert.equal(unknown.storage.assistantContextOwner, undefined);
});


test('首连前刚打开的空页面组不被清掉，未知账号的旧会话仍清理', async () => {
  const s = fixture();
  delete s.storage.assistantContextOwner;
  s.storage.groupAssistantContexts[20] = { groupId: 20, tabIds: [2], activeTabId: 2 };
  s.storage.tabToAssistantGroup[2] = 20;
  await s.reconcileAssistantContextOwner('https://ba.test', 'alice');
  assert.equal(s.storage.groupAssistantContexts[10], undefined);
  assert.deepEqual(s.storage.groupAssistantContexts[20].tabIds, [2]);
  assert.equal(s.storage.tabToAssistantGroup[2], 20);
  assert.equal(s.storage.bindings, undefined);
});
