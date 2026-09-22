import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setControlPaused, runWithControl, drainControl, executeScript, assertControlAllowed } from '../src/bg/control.js';

const event = () => ({ listeners: [], addListener(fn) { this.listeners.push(fn); } });
const memory = (initial = {}) => ({
  data: initial,
  async get(keys) { return structuredClone(Object.fromEntries((typeof keys === 'string' ? [keys] : keys).map((k) => [k, this.data[k]]))); },
  async set(values) { Object.assign(this.data, structuredClone(values)); },
  async remove(keys) { for (const key of keys) delete this.data[key]; },
});

test('pause fences later steps of an in-flight browser command and waits for it', async () => {
  const calls = [];
  globalThis.chrome = { scripting: { executeScript: async () => calls.push('script') } };
  let next;
  const barrier = new Promise((resolve) => { next = resolve; });
  const pending = runWithControl(41, async () => {
    await executeScript({ target: { tabId: 41 } });
    await barrier;
    await executeScript({ target: { tabId: 41 } });
  });
  await Promise.resolve(); await Promise.resolve();
  setControlPaused([41], true);
  const rejected = assert.rejects(pending, { code: 'control_paused' });
  let drained = false;
  const drain = drainControl([41]).then(() => { drained = true; });
  await Promise.resolve(); assert.equal(drained, false);
  next(); await rejected; await drain;
  assert.deepEqual(calls, ['script']);
  assert.throws(() => assertControlAllowed(41), { code: 'control_paused' });
  setControlPaused([41], false);
});

test('background pause/resume retains session, reloads page and fails closed', async (t) => {
  const session = memory({
    bindings: { 1: 'original', 2: 'original' },
    tabToAssistantGroup: { 1: 7, 2: 7 },
    groupAssistantContexts: { 7: { groupId: 7, sessionId: 'original', tabIds: [1, 2], activeTabId: 1 } },
  });
  const local = memory({ serverUrl: 'http://ba.test', apiKey: 'test', clientId: 'test', auth: { accessToken: 'test' }, authServerUrl: 'http://ba.test' });
  const messages = [], requests = [], sent = [], scripts = [];
  let pageError = false, stopError = false;
  let holdSend = null, sendStarted = null;
  let sessionStatus = "interrupted";
  let activeTabId = 1;
  const groupIds = new Map([[1, 7], [2, 7]]);
  const tab = (id) => ({ id, active: id === activeTabId, groupId: groupIds.get(id) ?? -1, windowId: 1, title: '表单', url: 'http://page.test/' });
  const runtime = { onMessage: event(), sendMessage: async () => {}, getPlatformInfo: async () => ({ os: 'mac' }) };
  globalThis.chrome = {
    storage: { local, session }, runtime,
    tabs: { onActivated: event(), onUpdated: event(), onCreated: event(), onRemoved: event(),
      get: async (id) => tab(id), query: async () => [tab(activeTabId)],
      sendMessage: async (id, message) => { messages.push({ id, ...message }); }, group: async ({ tabIds }) => { for (const id of [tabIds].flat()) groupIds.set(id, 7); return 7; },
      ungroup: async (tabIds) => { for (const id of [tabIds].flat()) groupIds.delete(id); },
      update: async () => { throw new Error('Unexpected navigation'); },
    },
    tabGroups: { get: async () => ({}), update: async () => {} },
    sidePanel: { setPanelBehavior: async () => {}, setOptions: async () => {} },
    action: { onClicked: event() },
    webNavigation: { onCreatedNavigationTarget: event() },
    alarms: { create() {}, onAlarm: event() },
    debugger: { onDetach: event(), attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}) },
    scripting: { executeScript: async (options) => {
      scripts.push(options);
      if (pageError) throw new Error('page inaccessible');
      return [{ frameId: 0, result: { pageContent: '用户已把目的地改成上海', summary: {} } }];
    } },
  };
  const timers = [];
  const interval = globalThis.setInterval;
  globalThis.setInterval = (...args) => { const id = interval(...args); timers.push(id); return id; };
  t.after(() => { timers.forEach(clearInterval); globalThis.setInterval = interval; });
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    requests.push({ path, body: options.body ? JSON.parse(options.body) : null });
    if (path.endsWith('/stop') && stopError) return new Response('unavailable', { status: 503 });
    if (path.endsWith('/messages')) return Response.json([]);
    if (path === '/api/sessions/original') return Response.json({ status: sessionStatus });
    if (path.endsWith('/send') && holdSend) { sendStarted(); await holdSend; }
    if (path.endsWith('/stop') || path.endsWith('/send')) return Response.json({ ok: true });
    throw new Error('Unexpected API: ' + path);
  };
  let socket;
  globalThis.WebSocket = class {
    static OPEN = 1; static CONNECTING = 0;
    readyState = 0;
    constructor() { socket = this; queueMicrotask(() => { this.readyState = 1; this.onopen(); }); }
    close() { this.readyState = 3; }
    send(text) {
      const message = JSON.parse(text); sent.push(message);
      if (message.type === 'auth') queueMicrotask(() => this.onmessage({ data: JSON.stringify({ type: 'auth_ok', user: {} }) }));
      if (message.type === 'register') for (const binding of message.bindings) queueMicrotask(() => this.onmessage({ data: JSON.stringify({ type: 'bound', tab_id: binding.tab_id, session_id: binding.session_id }) }));
      if (message.type === 'bind') queueMicrotask(() => this.onmessage({ data: JSON.stringify({ type: 'bound', tab_id: message.tab_id, session_id: message.session_id }) }));
    }
  };
  await import('../background.js');
  const call = (message, tabId = activeTabId) => new Promise((resolve) => runtime.onMessage.listeners[0]({ tabId, windowId: 1, ...message }, { tab: tab(tabId) }, resolve));
  const execute = (tabId, action = 'scroll') => socket.onmessage({ data: JSON.stringify({ type: 'execute', id: 'cmd', action, tab_id: tabId, args: { y: 300 } }) });
  await new Promise((resolve) => setImmediate(resolve));
  // Native new-tab events may carry an opener even though no page initiated
  // a navigation. That relationship alone must never grant task membership.
  chrome.tabs.onCreated.listeners[0]({ ...tab(3), openerTabId: 1, url: 'chrome://newtab/' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(groupIds.has(3), false, 'ordinary new tab must remain ungrouped despite its opener');
  assert.equal(session.data.bindings[3], undefined);
  chrome.webNavigation.onCreatedNavigationTarget.listeners[0]({ sourceTabId: 1, tabId: 3, url: 'about:blank' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(groupIds.get(3), 7, 'page-created blank popup still inherits the task');
  assert.equal(session.data.bindings[3], 'original');
  groupIds.delete(3);
  chrome.tabs.onUpdated.listeners[0](3, { groupId: -1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await call({ type: 'STOP_AGENT' })).success, true);
  assert.equal(session.data.groupAssistantContexts[7].controlPaused, true);
  assert.equal(session.data.groupAssistantContexts[7].sessionId, 'original');
  assert.deepEqual(session.data.bindings, { 1: 'original', 2: 'original' });
  const beforeScripts = scripts.length;
  await execute(1); await execute(2);
  assert.equal(scripts.length, beforeScripts);
  assert.equal(sent.at(-1).code, 'control_paused');
  assert.ok(messages.some((m) => m.id === 2 && m.controlPaused));
  assert.equal((await call({ type: 'sidepanel:bindCurrentTab', sessionId: 'original' })).success, false);
  await socket.onmessage({ data: JSON.stringify({ type: 'auth_ok', user: {} }) });
  await execute(1); assert.equal(sent.at(-1).code, 'control_paused');
  // Logout removes transport bindings, but a paused group remains the same
  // conversation after authentication is restored. Resume performs the rebind.
  await call({ type: 'sidepanel:logout' });
  assert.deepEqual(session.data.bindings, {});
  await local.set({ apiKey: 'test', auth: { accessToken: 'test' } });
  const restored = await call({ type: 'sidepanel:getGroupAssistantContext' });
  assert.equal(restored.context.sessionId, 'original');
  assert.equal(restored.context.controlPaused, true);
  pageError = true;
  assert.equal((await call({ type: 'browser:resumeControl' })).success, false);
  assert.equal(session.data.groupAssistantContexts[7].controlPaused, true);
  assert.equal(requests.some((r) => r.path.endsWith('/send')), false);
  pageError = false; activeTabId = 2; sessionStatus = "waiting_for_input";
  assert.equal((await call({ type: 'browser:resumeControl' })).success, true);
  assert.equal(session.data.groupAssistantContexts[7].controlPaused, false);
  assert.equal(session.data.groupAssistantContexts[7].activeTabId, 2);
  const resume = requests.find((r) => r.path.endsWith('/send'));
  assert.equal(resume.body.message, null);
  assert.equal(resume.body.resume_browser, true);
  assert.equal(resume.path, '/api/browser-extension/sessions/original/send');
  assert.match(resume.body.browser_safety_context, /用户已把目的地改成上海/);
  assert.equal(requests.some((r) => r.path === '/api/sessions'), false);
  // Taking over while the resume HTTP request is in flight must stop the late send as well.
  await call({ type: 'HUMAN_TAKEOVER' });
  let releaseSend;
  holdSend = new Promise((resolve) => { releaseSend = resolve; });
  const started = new Promise((resolve) => { sendStarted = resolve; });
  const resuming = call({ type: 'browser:resumeControl' });
  await started;
  const pausing = call({ type: 'HUMAN_TAKEOVER' });
  await new Promise((resolve) => setImmediate(resolve));
  releaseSend();
  assert.equal((await resuming).success, false);
  assert.equal((await pausing).paused, true);
  assert.ok(requests.at(-1).path.endsWith('/stop'));
  assert.equal(session.data.groupAssistantContexts[7].controlPaused, true);
  holdSend = null;
  await call({ type: 'browser:resumeControl' });
  // The first side-panel REST send is owned by the background as well.
  let releasePanelSend;
  holdSend = new Promise((resolve) => { releasePanelSend = resolve; });
  const panelStarted = new Promise((resolve) => { sendStarted = resolve; });
  const sendingPanel = call({ type: 'sidepanel:sendMessage', sessionId: 'original', message: 'check the form' });
  await panelStarted;
  let panelPaused = false;
  const pausingPanel = call({ type: 'HUMAN_TAKEOVER' }).then((result) => { panelPaused = true; return result; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(panelPaused, false);
  releasePanelSend();
  await sendingPanel;
  assert.equal((await pausingPanel).paused, true);
  assert.ok(requests.at(-1).path.endsWith('/stop'));
  assert.equal((await call({ type: 'sidepanel:sendMessage', sessionId: 'original', message: 'late' })).success, false);
  assert.equal((await call({ type: 'sidepanel:command', event: 'chat:send', payload: { session_id: 'original', message: 'late' } })).success, false);
  holdSend = null;
  await call({ type: 'browser:resumeControl' });
  stopError = true;
  assert.equal((await call({ type: 'HUMAN_TAKEOVER' })).success, false);
  await execute(2); assert.equal(sent.at(-1).code, 'control_paused');
  stopError = false;
  assert.equal((await call({ type: 'browser:endConversation' })).success, true);
  assert.deepEqual(session.data.bindings, {});
  assert.equal(session.data.groupAssistantContexts?.[7], undefined);
  await execute(2); assert.equal(sent.at(-1).ok, false);
  await execute(2, 'open'); assert.match(sent.at(-1).error, /页面未绑定/);
  assert.equal((await call({ type: "sidepanel:bindCurrentTab", sessionId: "original" })).success, true);
  assert.equal(session.data.groupAssistantContexts[7].sessionId, "original");
  await call({ type: 'HUMAN_TAKEOVER' });
  assert.equal((await call({ type: 'sidepanel:setServerUrl', serverUrl: 'http://new-ba.test' })).success, true);
  assert.equal(session.data.groupAssistantContexts?.[7], undefined);
  assert.doesNotThrow(() => assertControlAllowed(2));

});
