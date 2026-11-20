import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import { runWithControl, assertControlAllowed, setControlPaused, drainControl } from '../src/bg/control.js';

const source = stripTypeScriptTypes(await readFile(new URL('../src/sidepanel/extension-chat-adapter.ts', import.meta.url), 'utf8'));
function preparationFixture() {
  let creates = 0, bindFails = false, createFails = false;
  const calls = [];
  const adapter = vm.runInNewContext(source.replace(/\bexport /g, '') + '\n({createBrowserSessionPreparer})', {
    URL, chrome: {
      tabs: { query: async () => [{ id: 1, windowId: 10 }] },
      runtime: { sendMessage: async (msg) => {
        calls.push(msg);
        if (msg.type === 'popup:getState') return { serverUrl: 'https://ba.test' };
        if (msg.type === 'sidepanel:getAuthToken') return { accessToken: 'token' };
        if (msg.type === 'sidepanel:bindCurrentTab' && bindFails) return { success: false, error: 'bind failed' };
        return { success: true };
      } },
    },
  });
  const requests = [];
  const client = { json: async () => {}, sessions: { createSessionWithRequest: async (request) => {
    creates++;
    requests.push(request);
    if (createFails) throw new Error('create failed');
    return { session_id: 'session-1' };
  } } };
  return { prepare: adapter.createBrowserSessionPreparer(client), calls, requests, creates: () => creates,
    failBind: (value) => { bindFails = value; }, failCreate: (value) => { createFails = value; } };
}
const context = { groupId: 7, openedAt: 'today', activeTabId: 1, tabIds: [1], windowId: 10 };

test('create once, bind before sending, reuse after bind failure and on later turns', async () => {
  const f = preparationFixture();
  f.failBind(true);
  await assert.rejects(f.prepare(context, { enabledPluginIds: ["calendar"] }), /bind failed/);
  assert.equal(JSON.stringify(f.requests[0].enabled_plugin_ids), '["calendar"]');
  assert.equal(f.creates(), 1);
  f.failBind(false);
  assert.equal(await f.prepare(context), 'session-1');
  assert.equal(await f.prepare({ ...context, sessionId: 'session-1' }), 'session-1');
  assert.equal(f.creates(), 1);
  assert.equal(f.calls.filter((c) => c.type === 'sidepanel:bindCurrentTab').length, 3);
  assert.equal(f.calls.some((c) => c.type === 'sidepanel:command'), false);
});

test('failed creation is retryable; paused control never creates or binds', async () => {
  const f = preparationFixture();
  await assert.rejects(f.prepare({ ...context, controlPaused: true }), /助手继续/);
  assert.equal(f.creates(), 0);
  assert.equal(f.calls.length, 0);
  f.failCreate(true);
  await assert.rejects(f.prepare(context), /create failed/);
  f.failCreate(false);
  await f.prepare(context);
  assert.equal(f.creates(), 2);
});

const bg = await readFile(new URL('../background.js', import.meta.url), 'utf8');
const start = bg.indexOf('    } else if (msg.type === "sidepanel:command") {');
const end = bg.indexOf('    } else if (msg.type === "sidepanel:bindCurrentTab")', start);
const branch = bg.slice(start, end).replace(/^    } else if \(msg.type === "sidepanel:command"\) \{/, '').trim();
function commandFixture() {
  const sent = [];
  let owned = true, release;
  setControlPaused([1], false);
  const run = vm.runInNewContext(`(async (msg) => { ${branch} })`, {
    scopeChanges: Promise.resolve(),
    getCurrentGroupAssistantContext: async () => owned ? { sessionId: 'session-1', activeTabId: 1 } : null,
    runWithControl, assertControlAllowed,
    getBotBaClient: async () => ({ baseUrl: 'https://ba.test' }),
    refreshAuth: async () => ({ accessToken: 'token' }),
    buildBrowserRuntimeContext: () => 'Browser safety and current page',
    sendSocketCommand: async (_base, _token, event, payload) => {
      sent.push({ event, payload });
      if (release) await release.promise;
      return { status: 'accepted' };
    },
    sendResponse: () => {},
  });
  return { run, sent, pause: () => { setControlPaused([1], true); }, drain: () => drainControl([1]), leave: () => { owned = false; },
    hold: () => { let resolve; release = { promise: new Promise((r) => { resolve = r; }) }; return resolve; } };
}
const payload = { session_id: 'session-1', client_request_id: 'original-request', message: [{ type: 'text', text: 'hello' }], options: { model: 'model',
  thinking_override: false, reasoning_level: 'high', topic_asset_refs: [{ topic_id: 'topic', path: 'folder/file.txt' }] },
  app_context: { existing: 'application snapshot' } };

test('first and subsequent SDK payloads retain the full contract at the control boundary', async () => {
  const f = commandFixture();
  for (let i = 0; i < 2; i++) await f.run({ type: 'sidepanel:command', event: 'chat:append', payload });
  assert.deepEqual(f.sent[0], f.sent[1]);
  const actual = f.sent[0].payload;
  for (const key of ['message', 'client_request_id', 'options'])
    assert.deepEqual(actual[key], payload[key]);
  assert.equal(actual.app_context.application, payload.app_context);
  assert.match(actual.app_context.browser_extension.runtime_context, /Browser safety/);
  assert.equal(payload.app_context.browser_extension, undefined);
});

test('pause and removed ownership reject before transport; observer closure does not abort acceptance', async () => {
  const paused = commandFixture(); paused.pause();
  await assert.rejects(paused.run({ event: 'chat:append', payload }), /助手继续/);
  assert.equal(paused.sent.length, 0);
  const moved = commandFixture(); moved.leave();
  await assert.rejects(moved.run({ event: 'chat:append', payload }), /不属于/);
  assert.equal(moved.sent.length, 0);
  const active = commandFixture(); const release = active.hold();
  const pending = active.run({ event: 'chat:append', payload });
  await new Promise((resolve) => setImmediate(resolve));
  active.leave();
  release(); await pending;
  assert.equal(active.sent.length, 1);
});

test('concurrent preparation shares creation; append and queue keep their protocol payloads', async () => {
  const f = preparationFixture();
  assert.deepEqual(await Promise.all([f.prepare(context), f.prepare(context)]), ['session-1', 'session-1']);
  assert.equal(f.creates(), 1);
  const command = commandFixture();
  await command.run({ event: 'chat:append', payload });
  assert.deepEqual(command.sent[0].payload.options, payload.options);
  assert.deepEqual(command.sent[0].payload.app_context.application, payload.app_context);
  await command.run({ event: 'chat:queue:update', payload });
  assert.equal(command.sent[1].payload, payload);
  await assert.rejects(command.run({ event: 'session:delete', payload }), /不支持/);
  assert.equal(command.sent.length, 2);
});


test('human takeover drains a background-owned SDK command even if its panel closes', async () => {
  const f = commandFixture(); const release = f.hold();
  const pending = f.run({ event: 'chat:append', payload });
  await new Promise((resolve) => setImmediate(resolve));
  f.leave(); f.pause();
  let drained = false;
  const drain = f.drain().then(() => { drained = true; });
  await Promise.resolve(); assert.equal(drained, false);
  release(); await pending; await drain;
  assert.equal(drained, true);
  setControlPaused([1], false);
});
