/** Checks for the per-user push endpoint.
 *
 * Two properties matter most here, and both are the kind that fail silently:
 * a push must be attributed to the token's owner (never to whoever happens to
 * be the sole user), and a replay must not double-store. The rest asserts the
 * response codes a caller is told to branch on.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentSession } from '@blade-hq/agent-client';
import type { Engine } from '../server/engine.js';
import { Store, hash } from '../server/store.js';

// createApp() listens on import unless this flag is present, and a running dev
// server already holds the port. Set it before the dynamic import below.
process.argv.push('--no-listen');
const { createApp } = await import('../server/index.js');

/** A bare store, for the token-management behaviour that needs no HTTP. */
import { testConfig, TEST_BA_URL } from './support.js';

async function makeStore() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-push-store-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  store.saveUser({ id: 'u1', name: '用户一', avatar: null }, 'ba-u1');
  return { store, directory, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

async function makeApp(users: { id: string; name: string }[]) {
  const dataDir = mkdtempSync(join(tmpdir(), 'pa-push-'));
  const bootstrap = new Store(dataDir, { baUrl: TEST_BA_URL });
  for (const user of users) bootstrap.saveUser({ id: user.id, name: user.name, avatar: null }, `ba-${user.id}`);
  bootstrap.close();
  const { app, engine, store } = await createApp(testConfig({ dataDir, publicUrl: 'http://pa.test' }));
  engine.blade.connect = async () => { throw new Error('offline test'); };
  return { app, engine, store, cleanup: async () => { await app.close(); rmSync(dataDir, { recursive: true, force: true }); } };
}

function routePending(store: Store, engine: Engine) {
  store.run("UPDATE channel_events SET created_at=? WHERE status='pending'", new Date(Date.now() - 2001).toISOString());
  engine.wake();
}

const body = (over: Record<string, unknown> = {}) => ({
  source: 'ci', message_id: 'om_1', content: '一条外部事件', ...over,
});

test('a pushed event is stored under the token owner', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const created = store.createPushToken('u1', '测试');
    const response = await app.inject({ method: 'POST', url: `/api/push/${created.token}`, payload: body() });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { stored: 1, duplicates: 0, skipped: 0 });
    const events = store.channelEvents('u1');
    assert.equal(events.length, 1);
    assert.equal(events[0].content, '一条外部事件');
    // The event must be owned outright, not left for the NULL-owner fallback.
    const row = store.get<{ owner: string }>('SELECT owner FROM channel_events WHERE message_id=?', 'om_1');
    assert.equal(row?.owner, 'u1');
  } finally { await cleanup(); }
});

test('one owner cannot see another owner push', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }, { id: 'u2', name: '用户二' }]);
  try {
    const first = store.createPushToken('u1', '');
    const second = store.createPushToken('u2', '');
    await app.inject({ method: 'POST', url: `/api/push/${first.token}`, payload: body({ message_id: 'om_a', content: '属于一号' }) });
    await app.inject({ method: 'POST', url: `/api/push/${second.token}`, payload: body({ message_id: 'om_b', content: '属于二号' }) });
    assert.deepEqual(store.channelEvents('u1').map(e => e.content), ['属于一号']);
    assert.deepEqual(store.channelEvents('u2').map(e => e.content), ['属于二号']);
  } finally { await cleanup(); }
});

test('a token only ever writes to its own owner, whatever the body claims', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }, { id: 'u2', name: '用户二' }]);
  try {
    const first = store.createPushToken('u1', '');
    // A body carrying someone else's identity fields must not move the event.
    const response = await app.inject({
      method: 'POST', url: `/api/push/${first.token}`,
      payload: body({ account_id: 'u2', sender_id: 'u2', owner: 'u2' }),
    });
    assert.equal(response.statusCode, 200);
    assert.equal(store.channelEvents('u2').length, 0);
    assert.equal(store.channelEvents('u1').length, 1);
  } finally { await cleanup(); }
});

test('replaying the same source and message_id stores it once', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const created = store.createPushToken('u1', '');
    const url = `/api/push/${created.token}`;
    const first = await app.inject({ method: 'POST', url, payload: body() });
    const second = await app.inject({ method: 'POST', url, payload: body() });
    assert.deepEqual(first.json(), { stored: 1, duplicates: 0, skipped: 0 });
    assert.deepEqual(second.json(), { stored: 0, duplicates: 1, skipped: 0 });
    assert.equal(store.channelEvents('u1').length, 1);
  } finally { await cleanup(); }
});

test('different sources numbering from 1 do not collide', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const created = store.createPushToken('u1', '');
    const url = `/api/push/${created.token}`;
    // Two independent systems both calling their first message "1" is normal,
    // so the pair has to identify the message, not the id alone.
    assert.equal((await app.inject({ method: 'POST', url, payload: body({ source: 'ci', message_id: '1' }) })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url, payload: body({ source: 'monitor', message_id: '1' }) })).statusCode, 200);
    assert.equal(store.channelEvents('u1').length, 2);
    assert.deepEqual(store.channelEvents('u1').map(e => e.pushSource).sort(), ['ci', 'monitor']);
  } finally { await cleanup(); }
});

test('the same source and message_id from two users both survive', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }, { id: 'u2', name: '用户二' }]);
  try {
    const first = store.createPushToken('u1', '');
    const second = store.createPushToken('u2', '');
    await app.inject({ method: 'POST', url: `/api/push/${first.token}`, payload: body({ content: '一号的' }) });
    await app.inject({ method: 'POST', url: `/api/push/${second.token}`, payload: body({ content: '二号的' }) });
    assert.deepEqual(store.channelEvents('u1').map(e => e.content), ['一号的']);
    assert.deepEqual(store.channelEvents('u2').map(e => e.content), ['二号的']);
  } finally { await cleanup(); }
});

test('the source is recorded as given, without interpretation', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const created = store.createPushToken('u1', '');
    await app.inject({ method: 'POST', url: `/api/push/${created.token}`, payload: body({ source: '  我的监控  ' }) });
    // Trimmed, but otherwise untouched: no mapping, no validation against a list.
    assert.equal(store.channelEvents('u1')[0].pushSource, '我的监控');
  } finally { await cleanup(); }
});

test('a push without a source is rejected', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const created = store.createPushToken('u1', '');
    const response = await app.inject({
      method: 'POST', url: `/api/push/${created.token}`,
      payload: { message_id: 'om_1', content: '没有来源' },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(store.channelEvents('u1').length, 0);
  } finally { await cleanup(); }
});

test('the full URL can be read back later', async () => {
  const { store, cleanup } = await makeStore();
  try {
    const created = store.createPushToken('u1', '我的系统');
    // The panel lists tokens through a fresh read, so the secret has to survive
    // a round trip through the database rather than living only in the return
    // value of createPushToken.
    const [listed] = store.pushTokens('u1');
    assert.equal(listed.id, created.id);
    assert.equal(listed.label, '我的系统');
    assert.equal(listed.token, created.token);
    assert.equal(store.pushTokenOwner(listed.token)?.owner, 'u1');
  } finally { await cleanup(); }
});

test('rotating an address invalidates the one it replaced', async () => {
  const { store, cleanup } = await makeStore();
  try {
    const created = store.createPushToken('u1', '');
    const rotated = store.rotatePushToken('u1', created.id)!;
    assert.notEqual(rotated.token, created.token);
    assert.equal(store.pushTokenOwner(created.token), undefined);
    assert.equal(store.pushTokenOwner(rotated.token)?.owner, 'u1');
    // The row survives, so the list keeps one entry under the same id.
    const listed = store.pushTokens('u1');
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, created.id);
    assert.equal(listed[0].token, rotated.token);
  } finally { await cleanup(); }
});

test('one user cannot read another user address', async () => {
  const { store, cleanup } = await makeStore();
  try {
    store.saveUser({ id: 'u2', name: '用户二', avatar: null }, 'ba-u2');
    store.createPushToken('u1', '一号的');
    store.createPushToken('u2', '二号的');
    assert.deepEqual(store.pushTokens('u1').map(t => t.label), ['一号的']);
    assert.deepEqual(store.pushTokens('u2').map(t => t.label), ['二号的']);
  } finally { await cleanup(); }
});

test('the stored secret is not readable without the key file', async () => {
  const { store, cleanup } = await makeStore();
  try {
    const created = store.createPushToken('u1', '');
    const row = store.get<{ token_hash: string; token_secret: string }>(
      'SELECT token_hash,token_secret FROM push_tokens WHERE id=?', created.id)!;
    // The hash is one-way and the ciphertext is not the plaintext, so a copy of
    // the database alone does not hand anyone a working address.
    assert.equal(row.token_hash, hash(created.token));
    assert.notEqual(row.token_secret, created.token);
    assert.ok(!row.token_secret.includes(created.token));
  } finally { await cleanup(); }
});

test('an unknown, disabled or rotated token is rejected', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const unknown = await app.inject({ method: 'POST', url: '/api/push/not-a-real-token', payload: body() });
    assert.equal(unknown.statusCode, 401);

    const created = store.createPushToken('u1', '');
    store.enablePushToken('u1', created.id, false);
    const disabled = await app.inject({ method: 'POST', url: `/api/push/${created.token}`, payload: body() });
    assert.equal(disabled.statusCode, 401);

    store.enablePushToken('u1', created.id, true);
    const rotated = store.rotatePushToken('u1', created.id)!;
    const stale = await app.inject({ method: 'POST', url: `/api/push/${created.token}`, payload: body() });
    assert.equal(stale.statusCode, 401);
    const fresh = await app.inject({ method: 'POST', url: `/api/push/${rotated.token}`, payload: body() });
    assert.equal(fresh.statusCode, 200);
  } finally { await cleanup(); }
});

test('a push is queued as an instruction for the owner assistant', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const created = store.createPushToken('u1', '');
    await app.inject({ method: 'POST', url: `/api/push/${created.token}`, payload: body({ content: '构建失败' }) });
    routePending(store, engine);
    // The wake loop turns the stored event into an instruction on the main
    // conversation, which is the same path channel traffic uses.
    const queued = store.all<{ content: string; conversation_id: string }>(
      "SELECT json_extract(payload,'$.contextAttachments[0]') content,conversation_id FROM commands WHERE kind='instruction'");
    assert.equal(queued.length, 1);
    assert.match(queued[0].content, /外部事件推送/);
    assert.match(queued[0].content, /构建失败/);
    assert.equal(queued[0].conversation_id, store.main('u1').id);
    // Handed off, not left pending, so it cannot be delivered twice.
    assert.equal(store.get<{ n: number }>(
      "SELECT count(*) n FROM channel_events WHERE status='pending'")!.n, 0);
  } finally { await cleanup(); }
});

test('the same push delivered twice wakes the assistant once', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const created = store.createPushToken('u1', '');
    const url = `/api/push/${created.token}`;
    await app.inject({ method: 'POST', url, payload: body() });
    routePending(store, engine);
    const afterFirst = store.get<{ n: number }>("SELECT count(*) n FROM commands WHERE kind='instruction'")!.n;
    await app.inject({ method: 'POST', url, payload: body() });
    assert.equal(afterFirst, 1);
    assert.equal(store.get<{ n: number }>("SELECT count(*) n FROM commands WHERE kind='instruction'")!.n, 1);
  } finally { await cleanup(); }
});

test('one source burst is delivered as a single instruction', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const created = store.createPushToken('u1', '');
    const response = await app.inject({
      method: 'POST', url: `/api/push/${created.token}`,
      // One request, so they share a batch window and travel together.
      payload: { events: [
        body({ source: 'ci', message_id: '1', content: '第一条' }),
        body({ source: 'ci', message_id: '2', content: '第二条' }),
      ] },
    });
    assert.deepEqual(response.json(), { stored: 2, duplicates: 0, skipped: 0 });
    routePending(store, engine);
    const queued = store.all<{ content: string }>(
      "SELECT json_extract(payload,'$.contextAttachments[0]') content FROM commands WHERE kind='instruction'");
    assert.equal(queued.length, 1);
    assert.match(queued[0].content, /第一条/);
    assert.match(queued[0].content, /第二条/);
    assert.match(queued[0].content, /（2 条）/);
  } finally { await cleanup(); }
});

test('two sources are delivered as separate instructions', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const created = store.createPushToken('u1', '');
    await app.inject({
      method: 'POST', url: `/api/push/${created.token}`,
      payload: { events: [
        body({ source: 'ci', message_id: '1' }),
        body({ source: 'monitor', message_id: '1' }),
      ] },
    });
    routePending(store, engine);
    const sources = store.all<{ content: string }>(
      "SELECT json_extract(payload,'$.contextAttachments[0]') content FROM commands WHERE kind='instruction'")
      .map(row => JSON.parse(row.content).data.events[0].source);
    assert.deepEqual(sources.sort(), ['ci', 'monitor']);
  } finally { await cleanup(); }
});

test('one owner push does not wake another owner assistant', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }, { id: 'u2', name: '用户二' }]);
  try {
    const created = store.createPushToken('u1', '');
    await app.inject({ method: 'POST', url: `/api/push/${created.token}`, payload: body() });
    routePending(store, engine);
    const mine = store.get<{ n: number }>(
      "SELECT count(*) n FROM commands WHERE owner='u1' AND kind='instruction'")!.n;
    const theirs = store.get<{ n: number }>(
      "SELECT count(*) n FROM commands WHERE owner='u2' AND kind='instruction'")!.n;
    assert.equal(mine, 1);
    assert.equal(theirs, 0);
  } finally { await cleanup(); }
});

test('a malformed batch reports what it skipped instead of failing', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const created = store.createPushToken('u1', '');
    const response = await app.inject({
      method: 'POST', url: `/api/push/${created.token}`,
      payload: { events: [body({ message_id: 'om_ok' }), { source: 'ci' }] },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { stored: 1, duplicates: 0, skipped: 1 });

    const bad = await app.inject({ method: 'POST', url: `/api/push/${created.token}`, payload: { nothing: true } });
    assert.equal(bad.statusCode, 400);
  } finally { await cleanup(); }
});

test('the event reaches the owner event list, not the pipeline fallback', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const created = store.createPushToken('u1', '');
    await app.inject({ method: 'POST', url: `/api/push/${created.token}`, payload: body({ content: '外部推送' }) });
    routePending(store, engine);
    const events = store.channelEvents('u1');
    assert.equal(events[0].content, '外部推送');
    assert.equal(events[0].pushSource, 'ci');
    // Handed to the assistant, and the event list says so rather than leaving it
    // looking undelivered.
    assert.equal(events[0].status, 'routed');
    assert.match(events[0].reason ?? '', /外部推送/);
  } finally { await cleanup(); }
});

test('事件通知带上“默认不打扰”的默认值', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const created = store.createPushToken('u1', '');
    await app.inject({ method: 'POST', url: `/api/push/${created.token}`, payload: body() });
    routePending(store, engine);
    const queued = store.get<{ content: string }>(
      "SELECT json_extract(payload,'$.contextAttachments[0]') content FROM commands WHERE kind='instruction'")!;
    // 通知是模型做判断时读到的最近一段文字，因此默认值必须写在这里，
    // 不能只靠提示词里的长段说明。
    assert.match(queued.content, /默认不要打扰用户/);
    assert.match(queued.content, /只有真正紧急的事态才发消息/);
  } finally { await cleanup(); }
});

test('the push route is exempt from the browser-origin check', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const created = store.createPushToken('u1', '');
    // A caller from another machine sends no Origin header at all.
    const response = await app.inject({
      method: 'POST', url: `/api/push/${created.token}`,
      payload: body(), headers: { origin: 'http://elsewhere.test' },
    });
    assert.equal(response.statusCode, 200);
  } finally { await cleanup(); }
});


test('separate requests wait for the batch window and enqueue together atomically', async () => {
  const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const token = store.createPushToken('u1', '').token;
    await app.inject({ method: 'POST', url: `/api/push/${token}`, payload: body({ message_id: 'first' }) });
    await app.inject({ method: 'POST', url: `/api/push/${token}`, payload: body({ message_id: 'second' }) });
    assert.equal(store.all('SELECT * FROM commands').length, 0);
    store.run("CREATE TRIGGER reject_push_command BEFORE INSERT ON commands BEGIN SELECT RAISE(FAIL, 'injected failure'); END");
    assert.throws(() => routePending(store, engine), /injected failure/);
    assert.equal(store.pendingPushes('u1').length, 2, 'failed enqueue must roll back routing');
    store.run('DROP TRIGGER reject_push_command');
    engine.wake();
    const commands = store.all<{ payload: string }>('SELECT payload FROM commands');
    assert.equal(commands.length, 1);
    assert.equal(JSON.parse(commands[0].payload).contextAttachments[0].data.events.length, 2);
    assert.equal(store.pendingPushes('u1').length, 0);
  } finally { await cleanup(); }
});

test('out-of-range timestamps are rejected and delimiter pairs cannot collide', async () => {
  const { app, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const url = `/api/push/${store.createPushToken('u1', '').token}`;
    const invalid = await app.inject({ method: 'POST', url, payload: body({ occurred_at_ms: 8640000000000001 }) });
    assert.equal(invalid.statusCode, 400);
    for (const pair of [{ source: 'a:b', message_id: 'c' }, { source: 'a', message_id: 'b:c' }]) {
      const response = await app.inject({ method: 'POST', url, payload: body(pair) });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().stored, 1);
    }
    assert.equal(store.channelEvents('u1').length, 2);
  } finally { await cleanup(); }
});


for (const [name, content, count] of [['ASCII', 'a'.repeat(64000), 16], ['JSON escaping', '\u0001'.repeat(30000), 4]] as const) {
  test(`large ${name} batches stay below the serialized transport budget`, async () => {
    const { app, engine, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
    try {
      const response = await app.inject({ method: 'POST', url: `/api/push/${store.createPushToken('u1', '').token}`,
        payload: { events: Array.from({ length: count }, (_, i) => body({ message_id: String(i), content })) } });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().stored, count);
      routePending(store, engine);
      const commands = store.all<{ payload: string }>('SELECT payload FROM commands ORDER BY rowid');
      assert.ok(commands.length > 1);
      for (const command of commands) {
        const payload = JSON.parse(command.payload);
        assert.equal(payload.content, '请按 external-events Skill 处理新收到的外部事件资料。');
        assert.ok(Buffer.byteLength(JSON.stringify(payload.contextAttachments), 'utf8') <= 256 * 1024);
        const prepared = AgentSession.prototype.prepareSend.call({ sessionId: 'ba-test' } as AgentSession, payload.content, { contextAttachments: payload.contextAttachments });
        assert.deepEqual(prepared.options.contextAttachments, payload.contextAttachments);
        assert.ok(Buffer.byteLength(JSON.stringify({ message: prepared.content, prepared_options: { context_attachments: prepared.options.contextAttachments } }), 'utf8') < 1_000_000);
      }
      assert.equal(store.pendingPushes('u1').length, 0);
      const events = commands.flatMap(row => JSON.parse(row.payload).contextAttachments[0].data.events);
      for (let i = 0; i < count; i++) {
        const matching = events.filter(event => event.messageId === String(i));
        assert.equal(matching.length, 1);
        assert.equal(matching[0].content, content);
      }
    } finally { await cleanup(); }
  });
}


test('oversized event data and raw are rejected before persistence', async () => {
  const { app, store, cleanup } = await makeApp([{ id: 'u1', name: '用户一' }]);
  try {
    const url = `/api/push/${store.createPushToken('u1', '').token}`;
    for (const payload of [body({ content: '\u0001'.repeat(64000) }), body({ raw: { payload: 'a'.repeat(16384) } })]) {
      const response = await app.inject({ method: 'POST', url, payload });
      assert.equal(response.statusCode, 400);
    }
    assert.equal(store.channelEvents('u1').length, 0);
  } finally { await cleanup(); }
});
