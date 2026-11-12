import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';

const adapterSource = stripTypeScriptTypes(await readFile(new URL('../src/sidepanel/extension-chat-adapter.ts', import.meta.url), 'utf8'));
const backgroundSource = await readFile(new URL('../background.js', import.meta.url), 'utf8');
function functionSource(name) {
  const start = backgroundSource.indexOf(`async function ${name}(`);
  const end = backgroundSource.indexOf('\nasync function ', start + 1);
  return backgroundSource.slice(start, end);
}

function fixture(ownerWindow) {
  const tabs = new Map([[1, { id: 1, windowId: 10, active: true, url: 'https://work.test', title: 'Work' }], [2, { id: 2, windowId: 20, active: true, url: 'https://video.test', title: 'Video' }]]);
  const messages = [];
  const contexts = { 100: { groupId: 100, tabIds: [1], activeTabId: 1, sessionId: 'task-a' } };
  let focusedWindow = 20;
  const chrome = { tabs: {
    query: async (q) => [...tabs.values()].filter(t => t.active && t.windowId === (q.currentWindow ? ownerWindow : focusedWindow)),
    get: async (id) => { if (!tabs.has(id)) throw new Error('tab closed'); return tabs.get(id); },
  }, runtime: { sendMessage: async (msg) => {
    messages.push(msg);
    try {
      if (msg.type === 'sidepanel:getGroupAssistantContext') return { success: true, context: await bg.getCurrentGroupAssistantContext(msg.tabId, msg.windowId) };
      if (msg.type === 'sidepanel:bindCurrentTab') return { success: true, tabId: (await bg.getSidePanelTab(msg.tabId, msg.windowId)).id };
      return { success: true, ack: {} };
    } catch (e) { return { success: false, error: e.message }; }
  } } };
  const bg = vm.runInNewContext(`${functionSource('getSidePanelTab')}\n${functionSource('getCurrentGroupAssistantContext')}\n({getSidePanelTab,getCurrentGroupAssistantContext})`, {
    describeTaskGroup: async () => [], scopeChanges: Promise.resolve(), syncTabMembership: async () => {},
    chrome, tabToAssistantGroup: { 1: 100 }, groupAssistantContexts: contexts,
    loadGroupAssistantContexts: async () => {}, saveGroupAssistantContexts: async () => {}, contextForGroupTab: (tab, ctx) => ({ ...ctx, activeTabId: tab.id, title: tab.title, url: tab.url }),
  });
  const adapter = vm.runInNewContext(adapterSource.replace(/\bexport /g, '') + '\n({getCurrentPageContext,getCurrentGroupAssistantContext,bindCurrentTab,sendBrowserCommand,changeBrowserControl,nameTaskGroup})', { chrome, URL });
  return { adapter, bg, tabs, contexts, messages, focus: (id) => { focusedWindow = id; } };
}

test('each panel reads and binds its own window even while another window has focus', async () => {
  const a = fixture(10), b = fixture(20);
  for (const focused of [10, 20, 10, 20]) {
    a.focus(focused); b.focus(focused);
    const pageA = await a.adapter.getCurrentPageContext(), pageB = await b.adapter.getCurrentPageContext();
    assert.equal(pageA.tabId, 1); assert.equal(pageB.tabId, 2);
    assert.equal((await a.adapter.getCurrentGroupAssistantContext(pageA)).sessionId, 'task-a');
    assert.equal(await b.adapter.getCurrentGroupAssistantContext(pageB), null);
    assert.equal((await a.adapter.bindCurrentTab('task-a', 1)).tabId, 1);
    assert.equal(a.messages.at(-1).windowId, 10);
  }
});

test('stale clicks and missing/moved/closed target tabs never fall back to global focus', async () => {
  const f = fixture(10);
  f.tabs.get(1).active = false;
  f.tabs.set(3, { id: 3, windowId: 10, active: true });
  await assert.rejects(f.adapter.bindCurrentTab('task-a', 1), /网页已切换/);
  assert.equal(f.messages.length, 0);
  await assert.rejects(f.bg.getSidePanelTab(1, 10), /网页已切换/);
  assert.equal(await f.bg.getCurrentGroupAssistantContext(1, 10), null);
  await assert.rejects(f.bg.getSidePanelTab(undefined, undefined), /无法确定/);
  f.tabs.get(1).active = true; f.tabs.get(1).windowId = 20;
  await assert.rejects(f.bg.getSidePanelTab(1, 10), /网页已切换/);
  f.tabs.delete(1);
  await assert.rejects(f.bg.getSidePanelTab(1, 10), /tab closed/);
});

test('new main send, queue and control paths carry the owning window', async () => {
  const f = fixture(10);
  await f.adapter.sendBrowserCommand('chat:append', { session_id: 'task-a' }, () => assert.fail('must use background'));
  await f.adapter.changeBrowserControl('pauseControl');
  await f.adapter.nameTaskGroup('Task title');
  for (const message of f.messages) {
    assert.equal(message.tabId, 1);
    assert.equal(message.windowId, 10);
  }
  assert.equal(f.messages.at(-1).title, 'Task title');
});

test('delivery receipt queries use the SDK connection without acquiring browser control', async () => {
  const f = fixture(10);
  const receipt = { status: 'accepted', request_id: 'request-1' };
  assert.equal(await f.adapter.sendBrowserCommand('chat:queue:request', { session_id: 'task-a', client_request_id: 'request-1' }, async () => receipt), receipt);
  assert.equal(f.messages.length, 0);
});
