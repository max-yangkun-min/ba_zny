import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BladeClient, type ToolProvider } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
import type { LedgerEntry } from '../server/ledger.js';
import { createRouter } from '../server/router.js';
import { Store, type ConversationRow } from '../server/store.js';
import { testConfig } from './support.js';

const [baseUrl, directory, workspace] = process.argv.slice(2);
const owner = 'u';
const { token } = await (await fetch(`${baseUrl}/fixture/pa-credential`)).json() as { token: string };
const web = new BladeClient({ baseUrl, token: 'fixture-web-owner', tokenStorage: 'memory' });
const unknown = new BladeClient({ baseUrl, token: 'fixture-unverified', tokenStorage: 'memory' });

function launch(path: string) {
  const config = testConfig({ dataDir: path, baUrl: baseUrl });
  const store = new Store(path, config);
  store.saveUser({ id: owner, name: 'User', avatar: null }, token);
  const engine = new Engine(store, config);
  engine.modelSettings.sendOptions = async () => ({});
  return { store, engine };
}

let primary = launch(directory);
const secondary = launch(join(directory, 'other-instance'));
const main = primary.store.main(owner);
const other = secondary.store.main(owner);
const workerTaskId = crypto.randomUUID();
primary.store.run("INSERT INTO tasks(id,owner,title,instruction,status,created_at,updated_at,requester_conversation_id) VALUES(?,?,?,?,'stopped',?,?,?)",
  workerTaskId, owner, 'Retained Worker', 'Initial task', new Date().toISOString(), new Date().toISOString(), main.id);
const worker = primary.store.createConversation(owner, 'Retained Worker', workerTaskId);
primary.store.run("UPDATE conversations SET ba_id='pa-wait01' WHERE id=?", main.id);
primary.store.run("UPDATE conversations SET ba_id='pa-worker01',status='interrupted' WHERE id=?", worker.id);
secondary.store.run("UPDATE conversations SET ba_id='pa-other01' WHERE id=?", other.id);

function seedRoute(sessionId: string, route: { providerId: string; capability: string }, tools: string[]) {
  const meta = join(workspace, '.resource-meta', sessionId);
  mkdirSync(meta, { recursive: true });
  writeFileSync(join(meta, 'mcp-sources.json'), JSON.stringify([{ id: 'personal-assistant', url: `blade-rpc://${route.providerId}`, include_tools: tools }]));
  writeFileSync(join(meta, 'mcp-credentials.json'), JSON.stringify({ 'personal-assistant': route.capability }));
}

const route = primary.store.providerRoute(owner);
const otherRoute = secondary.store.providerRoute(owner);
assert.notEqual(route.providerId, otherRoute.providerId);
seedRoute('pa-worker01', { providerId: worker.id, capability: primary.store.decrypt(worker.capability) }, ['send_user_message']);
seedRoute('pa-wait01', { providerId: main.id, capability: primary.store.decrypt(main.capability) }, ['send_user_message']);
seedRoute('pa-other01', { providerId: other.id, capability: secondary.store.decrypt(other.capability) }, ['send_user_message']);

async function until<T>(check: () => T | Promise<T>, label: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const result = await check();
    if (result) return result as NonNullable<T>;
    if (Date.now() >= deadline) throw new Error(`timeout: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 30));
  }
}

async function sessionFacts(sessionId: string) {
  const response = await fetch(`${baseUrl}/fixture/facts?session_id=${sessionId}`);
  assert.ok(response.ok);
  return await response.json() as { entries: LedgerEntry[]; lease: string };
}
const facts = async (sessionId: string) => (await sessionFacts(sessionId)).entries;

function denied(entries: LedgerEntry[], executionId: string | null, reason: string) {
  return entries.some(entry => entry.input_run_id === executionId && entry.message?.role === 'tool' &&
    entry.message._error && String(entry.message.content).includes(reason));
}

function run(store: Store, conversationId: string, requestId: string) {
  return store.get<NonNullable<ReturnType<Store['ledger']['run']>>>('SELECT * FROM activity_runs WHERE conversation_id=? AND request_id=?', conversationId, requestId);
}

async function verify(store: Store, conversationId: string, sid: string, requestId: string, marker?: string) {
  const completed = await until(() => {
    const row = run(store, conversationId, requestId);
    return row?.status === 'completed' ? row : undefined;
  }, `completed ${marker ?? requestId}`);
  const entries = await facts(sid);
  const consumed = entries.filter(entry => entry.client_request_id === requestId && entry.kind === 'message' && entry.message?.role === 'user');
  assert.equal(consumed.length, 1, 'request consumed once');
  assert.equal(consumed[0].input_run_id, completed.execution_id);
  const nativeAnswers = entries.filter(entry => entry.client_request_id === requestId && entry.kind === 'ask_user_answer');
  if (nativeAnswers.length) assert.deepEqual(nativeAnswers.map(entry => entry.run_id), [completed.execution_id]);
  assert.ok(entries.some(entry => entry.kind === 'run_end' && entry.run_id === completed.execution_id && entry.status === 'completed'));
  if (marker) {
    const messages = store.all<{content:string; source:string}>('SELECT m.content,m.source FROM activity_publications p JOIN messages m ON m.id=p.message_id WHERE p.command_id=?', completed.command_id);
    assert.equal(messages.filter(message => message.content.includes(marker) && message.source === conversationId).length, 1);
  }
  return completed;
}

async function send(client: BladeClient, sid: string, content: string, options: Record<string, unknown> = {}) {
  const session = await client.hub.connect(sid);
  const requestId = crypto.randomUUID();
  const received = await session.send(content, { requestId, mode: 'executing', ...options });
  assert.equal(received.status, 'accepted', JSON.stringify(received));
  return requestId;
}

const workerRow = () => primary.store.conversation(worker.id) as ConversationRow;
const workerReleased = () => primary.engine.blade.peek(workerRow()) === undefined;
const waitWorker = async () => {
  await until(() => primary.store.task(owner, workerTaskId)?.status === 'succeeded' && workerReleased(), 'Worker result and observation released');
};
const hold = async () => assert.ok((await fetch(`${baseUrl}/fixture/hold`, { method: 'POST' })).ok);
const release = async () => assert.ok((await fetch(`${baseUrl}/fixture/release`, { method: 'POST' })).ok);
const caller = () => createRouter(primary.engine).createCaller({ owner, actor: owner, sourceVerified: true, engine: primary.engine });
const mainQuiet = () => until(() => !primary.store.get(`SELECT c.id FROM commands c JOIN activity_runs r ON r.command_id=c.id
  WHERE c.conversation_id=? AND (c.status='pending' OR c.status='sent' AND r.status IN ('pending','running','steered'))`, main.id), 'Main receipts consume and settle');

async function answerQuestion(client: BladeClient, marker: string, requestId?: string) {
  const questionRequest = requestId ?? await send(client, 'pa-wait01', marker);
  const native = await until(() => {
    const source = run(primary.store, main.id, questionRequest);
    const card = primary.store.messages(owner).filter(message => message.askUserQuestion?.status === 'waiting').at(-1);
    return source?.status === 'waiting_for_input' && card?.askUserQuestion ? { source, toolCallId: card.askUserQuestion.toolCallId } : undefined;
  }, `native question ${marker}`);
  const answerText = marker.replace('continuity-ask', marker.includes('-rule') ? 'continuity-rule-answer' : 'continuity-native-answer');
  const answer = await send(web, 'pa-wait01', answerText, { askUserAnswer: { tool_call_id: native.toolCallId, selections: { 0: [0] }, custom: {} } });
  const continuation = await verify(primary.store, main.id, 'pa-wait01', answer, answerText);
  assert.equal((await facts('pa-wait01')).filter(entry => entry.kind === 'ask_user_answer' && entry.client_request_id === answer && entry.data?.tool_call_id === native.toolCallId).length, 1);
  assert.notEqual(native.source.request_id, answer);
  assert.equal(continuation.activity_id, native.source.activity_id);
  return { question: questionRequest, answer, activityId: continuation.activity_id };
}

async function verifyLiveUpgrade() {
  const legacy = new Map<string, { provider: ToolProvider; disposed: boolean }>();
  for (const { engine } of [primary, secondary]) {
    const client = engine.blade.client(owner);
    const connect = client.connectToolProvider.bind(client);
    client.connectToolProvider = options => {
      const provider = connect(options);
      if ([main.id, other.id, worker.id].includes(options.providerId)) {
        assert.ok(!legacy.has(options.providerId), 'legacy provider registers once');
        const state = { provider, disposed: false };
        legacy.set(options.providerId, state);
        const dispose = provider.dispose.bind(provider);
        provider.dispose = () => { state.disposed = true; dispose(); };
      }
      return provider;
    };
  }
  const waiting = await send(web, 'pa-wait01', 'continuity-ask-upgrade');
  await until(async () => (await web.sessions.getSession('pa-wait01')).status === 'waiting_for_input', 'legacy Main waiting before upgrade');
  await hold();
  let running: string;
  try {
    running = await send(web, 'pa-other01', 'continuity-running-upgrade');
    await until(async () => (await facts('pa-other01')).some(entry => entry.client_request_id === running && entry.message?.role === 'user'), 'legacy running request consumed before upgrade');
    await until(async () => (await web.sessions.getSession('pa-other01')).status === 'running', 'legacy Main running before upgrade');
    primary.engine.start();
    secondary.engine.start();
    await until(() => legacy.has(main.id) && legacy.has(other.id), 'legacy routes attached while live');
    await Promise.all([legacy.get(main.id)!.provider.ready(), legacy.get(other.id)!.provider.ready()]);
    for (const [sid, id] of [['pa-wait01', main.id], ['pa-other01', other.id]]) {
      const current = await web.sessions.getSessionConfiguration(sid);
      assert.equal(current.configuration.mcp_sources[0].url, `blade-rpc://${id}`);
      assert.equal(legacy.get(id)!.disposed, false);
    }
  } finally { await release(); }
  await verify(secondary.store, other.id, 'pa-other01', running, 'continuity-running-upgrade');
  const answer = await answerQuestion(web, 'continuity-ask-upgrade', waiting);
  await until(() => legacy.get(main.id)!.disposed && legacy.get(other.id)!.disposed, 'legacy routes released after migration');
  assert.ok(!legacy.has(worker.id), 'idle migration skips legacy registration');
  for (const [sid, providerId] of [['pa-wait01', route.providerId], ['pa-other01', otherRoute.providerId]]) {
    const current = await web.sessions.getSessionConfiguration(sid);
    assert.equal(current.configuration.mcp_sources[0].url, `blade-rpc://${providerId}`);
  }
  console.log('REAL_CONTINUITY_LIVE_UPGRADE', JSON.stringify({ running, answer }));
}

try {
  await verifyLiveUpgrade();
  assert.ok(readFileSync(join(workspace, '.resource-meta', 'pa-worker01', 'mcp-sources.json'), 'utf8').includes(worker.id), 'settled Worker configuration waits for new work');
  primary.engine.delegation.append(owner, workerTaskId, 'continuity-pa');
  await until(() => !primary.engine.blade.needsConfigurationSync(worker.id), 'Worker configured before reuse');
  assert.ok(readFileSync(join(workspace, '.resource-meta', 'pa-worker01', 'mcp-sources.json'), 'utf8').includes(route.providerId));
  const local = primary.store.get<{ id: string }>('SELECT id FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1', worker.id)!;
  await verify(primary.store, worker.id, 'pa-worker01', local.id, 'continuity-pa');
  await waitWorker();
  await mainQuiet();
  await hold();
  primary.engine.delegation.append(owner, workerTaskId, 'continuity-stop-in-flight');
  const stopped = primary.store.get<{ id: string }>('SELECT id FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1', worker.id)!;
  await until(async () => (await facts('pa-worker01')).some(entry => entry.client_request_id === stopped.id && entry.message?.role === 'user'), 'stop targets a consumed Worker request');
  await caller().stopTask({ taskId: workerTaskId });
  try {
    await until(() => primary.store.ledger.run(stopped.id)?.status === 'interrupted' && primary.store.task(owner, workerTaskId)?.status === 'stopped' && workerReleased(), 'Worker stopped durably');
  } finally { await release(); }
  const workerWeb = await send(web, 'pa-worker01', 'continuity-worker-web');
  await verify(primary.store, worker.id, 'pa-worker01', workerWeb, 'continuity-worker-web');
  await waitWorker();
  console.log('REAL_CONTINUITY_STOPPED', JSON.stringify({ local: local.id, workerWeb }));

  const zero = await send(web, 'pa-worker01', 'continuity-zero-live');
  const zeroLive = await verify(primary.store, worker.id, 'pa-worker01', zero);
  assert.match(zeroLive.output, /zero-tool reply/);
  await waitWorker();
  assert.ok(primary.store.get("SELECT id FROM commands WHERE kind='result' AND json_extract(payload,'$.contextAttachments[0].data.commandId')=?", zeroLive.command_id));
  await mainQuiet();
  await until(async () => !(await sessionFacts('pa-worker01')).lease && !(await sessionFacts('pa-wait01')).lease, 'Worker and Main release runner leases before offline test');
  await primary.engine.drain();
  primary.engine.close();
  primary.store.close();
  let offline: string;
  try {
    offline = await send(web, 'pa-worker01', 'continuity-zero-offline');
    await until(async () => (await facts('pa-worker01')).some(entry => entry.kind === 'run_end' && entry.output?.includes('continuity-zero-offline')), 'offline zero-tool terminal persists in BA');
  } finally {
    primary = launch(directory);
    primary.engine.start();
  }
  const recovered = await verify(primary.store, worker.id, 'pa-worker01', offline);
  assert.match(recovered.output, /continuity-zero-offline/);
  await waitWorker();
  console.log('REAL_CONTINUITY_ZERO', JSON.stringify({ zero, offline, output: recovered.output }));

  await mainQuiet();
  await hold();
  const userMessage = crypto.randomUUID();
  await caller().send({ requestId: userMessage, content: 'continuity-steer-base', attachments: [] });
  const base = until(() => primary.store.get<{ id: string }>("SELECT id FROM commands WHERE json_extract(payload,'$.messageId')=?", userMessage), 'PA command retained');
  const first = await base;
  try {
    await until(async () => (await facts('pa-wait01')).some(entry => entry.kind === 'message' && entry.message?.role === 'user' && entry.client_request_id === first.id), 'PA base consumed before steering');
    const supplemental = await send(web, 'pa-wait01', 'continuity-steer-supplement');
    await release();
    const second = await verify(primary.store, main.id, 'pa-wait01', supplemental, 'continuity-steer-supplement');
    const original = await until(() => {
      const row = primary.store.ledger.run(first.id);
      return row?.status === 'interrupted' ? row : undefined;
    }, 'steered PA command stops owning the run');
    assert.equal(original.execution_id, second.execution_id);
    assert.notEqual(original.activity_id, second.activity_id);
    assert.equal((await facts('pa-wait01')).filter(entry => entry.client_request_id === first.id && entry.message?.role === 'user').length, 1);
    console.log('REAL_CONTINUITY_STEER', JSON.stringify({ pa: first.id, web: supplemental, executionId: second.execution_id }));
  } finally { await release(); }

  const native = await answerQuestion(web, 'continuity-ask-owner');
  console.log('REAL_CONTINUITY_ANSWER', JSON.stringify(native));

  const trusted = await send(web, 'pa-wait01', 'continuity-rule-owner');
  await verify(primary.store, main.id, 'pa-wait01', trusted, 'continuity-rule-owner');
  assert.ok(primary.store.rules(owner).some(rule => rule.text.includes('continuity-rule-owner')));
  await until(() => !primary.engine.blade.needsConfigurationSync(main.id), 'trusted rule configuration applied');
  const untrusted = await send(unknown, 'pa-wait01', 'continuity-rule-unknown');
  const untrustedRun = await verify(primary.store, main.id, 'pa-wait01', untrusted, 'continuity-rule-unknown');
  assert.ok(!primary.store.rules(owner).some(rule => rule.text.includes('continuity-rule-unknown')));
  assert.ok(denied(await facts('pa-wait01'), untrustedRun.execution_id, '修改规则需要你本人明确指示'));
  const external = crypto.randomUUID();
  await primary.engine.blade.client(owner).actionOrigins.bind('pa-wait01', external, ['fixture-event'], [{ id: 'fixture-event', kind: 'external' }]);
  const backendSession = await primary.engine.blade.client(owner).hub.connect('pa-wait01');
  assert.equal((await backendSession.send('continuity-rule-external', { requestId: external, mode: 'executing' })).status, 'accepted');
  const externalRun = await verify(primary.store, main.id, 'pa-wait01', external, 'continuity-rule-external');
  assert.ok(!primary.store.rules(owner).some(rule => rule.text.includes('continuity-rule-external')));
  assert.ok(denied(await facts('pa-wait01'), externalRun.execution_id, '修改规则需要你本人明确指示'));
  const externalQuestion = crypto.randomUUID();
  await primary.engine.blade.client(owner).actionOrigins.bind('pa-wait01', externalQuestion, ['fixture-event'], [{ id: 'fixture-event', kind: 'external' }]);
  assert.equal((await backendSession.send('continuity-ask-rule-external', { requestId: externalQuestion, mode: 'executing' })).status, 'accepted');
  const externalAnswer = await answerQuestion(web, 'continuity-ask-rule-external', externalQuestion);
  assert.ok(!primary.store.rules(owner).some(rule => rule.text.includes('continuity-rule-answer-rule-external')));
  assert.ok(denied(await facts('pa-wait01'), run(primary.store, main.id, externalAnswer.answer)!.execution_id, '修改规则需要你本人明确指示'));
  const ownerAnswer = await answerQuestion(web, 'continuity-ask-rule-owner');
  assert.ok(primary.store.rules(owner).some(rule => rule.text.includes('continuity-rule-answer-rule-owner')));
  await until(() => !primary.engine.blade.needsConfigurationSync(main.id), 'rule answer configuration applied');
  console.log('REAL_CONTINUITY_SETTINGS', JSON.stringify({ trusted, untrusted, external, externalAnswer, ownerAnswer }));

  seedRoute('pa-worker01', route, ['send_user_message', 'add_rule']);
  const [primaryRun, otherRun, roleProbe] = await Promise.all([
    send(web, 'pa-wait01', 'continuity-first-instance'),
    send(web, 'pa-other01', 'continuity-second-instance'),
    send(web, 'pa-worker01', 'continuity-rule-worker-denied'),
  ]);
  await Promise.all([
    verify(primary.store, main.id, 'pa-wait01', primaryRun, 'continuity-first-instance'),
    verify(secondary.store, other.id, 'pa-other01', otherRun, 'continuity-second-instance'),
    verify(primary.store, worker.id, 'pa-worker01', roleProbe, 'continuity-rule-worker-denied'),
  ]);
  assert.ok(!primary.store.messages(owner).some(message => message.content.includes('continuity-second-instance')));
  assert.ok(!secondary.store.messages(owner).some(message => message.content.includes('continuity-first-instance')));
  await waitWorker();
  assert.ok(denied(await facts('pa-worker01'), run(primary.store, worker.id, roleProbe)!.execution_id, '工具未对当前会话开放'));
  assert.ok(!primary.store.rules(owner).some(rule => rule.text.includes('continuity-rule-worker-denied')));

  primary.store.run("INSERT INTO workspace_groups(owner,group_id) VALUES('u','fixture-group') ON CONFLICT DO NOTHING");
  const paClient = primary.engine.blade.client(owner);
  paClient.sessions.createSessionWithRequest = async () => ({ session_id: 'pa-reset02' } as Awaited<ReturnType<typeof paClient.sessions.createSessionWithRequest>>);
  await caller().reset({ conversationId: main.id });
  assert.equal(primary.store.providerRoute(owner).providerId, route.providerId);
  const old = await send(web, 'pa-wait01', 'continuity-old-after-reset');
  await until(async () => {
    const entries = await facts('pa-wait01');
    const executions = entries.filter(entry => entry.client_request_id === old && entry.message?.role === 'user');
    return executions.length === 1 && !!executions[0].input_run_id && denied(entries, executions[0].input_run_id, '不存在或已重置');
  }, 'old session rejected by the PA provider');
  const next = await send(web, 'pa-reset02', 'continuity-after-reset');
  await verify(primary.store, primary.store.main(owner).id, 'pa-reset02', next, 'continuity-after-reset');
  assert.ok(!primary.store.messages(owner).some(message => message.content.includes('continuity-old-after-reset')));
  console.log('REAL_CONTINUITY_ISOLATION', JSON.stringify({ primaryRun, otherRun, roleProbe, old, next }));
} finally {
  for (const instance of [primary, secondary]) {
    await instance.engine.drain();
    instance.engine.close();
    instance.store.close();
  }
  for (const client of [web, unknown]) {
    client.hub.disposeAll();
    client.socket().disconnect();
  }
}
