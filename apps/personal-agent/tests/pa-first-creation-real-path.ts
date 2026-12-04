// First PA input through the Go create route, real retained Solution/MCP,
// queue, Go runner and PA SQLite. The model and sandbox are fixture peers.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';
import { Store } from '../server/store.js';
import type { LedgerEntry } from '../server/ledger.js';
import { testConfig } from './support.js';

const [baseUrl, directory, workspace] = process.argv.slice(2);
const owner = 'u';
const config = testConfig({ dataDir: directory, baUrl: baseUrl });
const store = new Store(directory, config);
store.saveUser({ id: owner, name: 'User', avatar: null }, 'fixture');
const group = readFileSync(join(workspace, '..', 'group-id'), 'utf8');
store.run('INSERT INTO workspace_groups(owner,group_id) VALUES(?,?)', owner, group);
const engine = new Engine(store, config);
engine.modelSettings.sendOptions = async () => ({});
const caller = createRouter(engine).createCaller({ owner, engine, sourceVerified: true });

async function until<T>(read: () => T | Promise<T>, description: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = await read();
    if (value) return value;
    assert.ok(Date.now() < deadline, description);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function history(sessionId: string): Promise<LedgerEntry[]> {
  const response = await fetch(`${baseUrl}/fixture/facts?session_id=${sessionId}`);
  assert.equal(response.status, 200);
  return (await response.json()).entries;
}

async function verifyInput(conversationId: string, text: string) {
  const requestId = crypto.randomUUID();
  const input = { conversationId, requestId, content: text, attachments: [] };
  await caller.send(input);
  await caller.send(input);
  const row = await until(() => {
    const conversation = store.conversation(conversationId);
    return conversation?.ba_id ? conversation : undefined;
  }, `${text}: PA persisted newly created BA session ID`);
  const sessionId = row.ba_id!;
  const publication = await until(() => store.get<{ id: string }>(
    "SELECT id FROM messages WHERE source=? AND role='assistant' AND instr(content,?)>0",
    conversationId, text,
  ), `${text}: tool routed to PA and published`);
  const terminal = await until(async () => {
    const entries = await history(sessionId);
    const consumed = entries.filter(entry => entry.kind === 'message' && entry.message?.role === 'user' &&
      String(entry.message.content).includes(text));
    if (!consumed.length) return;
    assert.equal(consumed.length, 1, 'retry consumed once');
    const execution = consumed[0].input_run_id;
    const end = entries.find(entry => entry.kind === 'run_end' && entry.run_id === execution);
    if (!end) return;
    assert.equal(end.status, 'completed');
    return { request: consumed[0].client_request_id, execution };
  }, `${text}: durable runner terminal`);
  assert.ok(terminal.request && terminal.execution);
  const run = store.get<{ request_id: string; execution_id: string }>(
    'SELECT request_id,execution_id FROM activity_runs WHERE conversation_id=? AND request_id=?',
    conversationId, terminal.request,
  );
  assert.equal(run?.request_id, terminal.request);
  assert.equal(run?.execution_id, terminal.execution);
  return { sessionId, publication, terminal };
}

try {
  const main = store.main(owner);
  const assistant = await caller.createAssistant({ name: 'New assistant' });
  assert.equal(main.ba_id, null);
  assert.equal(store.conversation(assistant.id)!.ba_id, null);

  const mainSession = await engine.blade.connect(main.id);
  const first = await verifyInput(main.id, 'next-after-stalled-history-first-create');
  assert.ok(store.get(
    "SELECT 1 FROM messages WHERE source=? AND instr(attachments,'preemption-note.txt')>0",
    main.id,
  ));
  await engine.blade.connect(assistant.id);
  const second = await verifyInput(assistant.id, 'new-assistant-first-input');
  assert.notEqual(first.sessionId, second.sessionId);

  const requestId = crypto.randomUUID();
  await caller.send({ conversationId: main.id, requestId, content: 'ask', attachments: [] });
  const question = await until(() => store.messages(owner).find(message => message.askUserQuestion?.status === 'waiting'), 'question reached inherited PA timeline');
  const toolCallId = question.askUserQuestion!.toolCallId;
  await until(() => store.get(
    "SELECT 1 FROM activity_runs WHERE conversation_id=? AND status='waiting_for_input'",
    main.id,
  ), 'PA persisted question execution ownership');
  await caller.answerQuestion({ messageId: question.id, answer: { selections: { 0: [0] } } });
  await until(async () => {
    const answer = (await history(first.sessionId)).find(entry => entry.kind === 'ask_user_answer' && entry.data?.tool_call_id === toolCallId);
    return answer && answer.run_id;
  }, 'same tool call resumed');
  const next = await verifyInput(main.id, 'main-input-after-resume');
  assert.equal(next.sessionId, first.sessionId);
  assert.equal(await mainSession.reloadHistory(), true);
  assert.ok((await history(first.sessionId)).some(entry => entry.kind === 'run_end' && entry.run_id === next.terminal.execution && entry.status === 'completed'));

  const detail = async (id: string) => engine.blade.client(owner).sessions.getSession(id);
  assert.equal((await detail(first.sessionId)).chat_group_id, group);
  assert.ok(!(await detail(second.sessionId)).chat_group_id);

  const request = (body: object, user = owner) => fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: { authorization: 'Bearer fixture', 'content-type': 'application/json', 'x-fixture-user': user },
    body: JSON.stringify(body),
  });
  const warm = await request({
    biz_role_id: null, model: null, enable_thinking: null,
    memory_enabled: null, disable_tools: null, compaction_ratio: null,
    template_id: 'default', runtime_type: 'sandbox', runtime_kind: 'lite',
  });
  assert.equal(warm.status, 200, await warm.clone().text());
  const warmId = (await warm.json()).session_id;
  assert.equal((await history(warmId)).filter(entry => entry.kind === 'message').length, 0);
  for (const body of [
    { unknown: true }, { anonymous: 'yes' }, { skip_confirmations: 'on' },
    { enable_thinking: 1 }, { compaction_ratio: false }, { compaction_ratio: '0.5' },
    { compaction_ratio: -0.1 }, { compaction_ratio: 1 }, { env: { TOKEN: null } },
    { env: { 'INVALID-NAME': 'value' } }, { mcp_sources: [{ id: 'rpc', url: 'blade-rpc://a/path' }] },
    { mcp_sources: [{ id: 'remote', url: 'https://example.com/mcp?token=private' }] },
    { solution_snapshot_session_id: warmId, solution_id: 'general_chat' },
    { template_id: 'default', solution_id: 'general_chat' }, { template_id: 'retired' },
    { runtime_type: 'daemon' }, { daemon_id: 'remote' }, { primary_skill_id: 'old-skill' },
    { anonymous: true, memory_enabled: true }, { anonymous: true, chat_group_id: group },
    { anonymous: true, excluded_computers: ['fixture-computer-u'] },
    { chat_group_id: group, template_id: 'skill_editor' },
  ]) {
    const invalid = await request(body);
    assert.equal(invalid.status, 422, JSON.stringify(body));
  }
  const configured = await request({
    solution_id: 'default', initiator: 'ui', compaction_ratio: 0.5, memory_enabled: false,
    disable_tools: ['platform:schedule'], env: { EXAMPLE: 'value' },
  });
  assert.equal(configured.status, 200, await configured.clone().text());
  const createdId = (await configured.json()).session_id;
  const detailResponse = await fetch(`${baseUrl}/api/sessions/${createdId}`, {
    headers: { authorization: 'Bearer fixture', 'x-fixture-user': owner },
  });
  assert.equal(detailResponse.status, 200);
  const configuration = await detailResponse.json();
  assert.equal(configuration.solution_id, 'general_chat');
  assert.equal(configuration.memory_enabled, false);
  assert.equal(configuration.initiator, 'ui');
  assert.equal(configuration.compaction_ratio, 0.5);
  assert.ok(configuration.disable_tools.includes('platform:schedule'));
  const unauthenticated = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST', body: JSON.stringify({ anonymous: true }),
  });
  assert.equal(unauthenticated.status, 401);
  assert.equal((await request({ chat_group_id: group }, 'other')).status, 404);

  const parent = await request({ parent_session_id: warmId });
  assert.equal(parent.status, 200, await parent.clone().text());
  const child = await request({ parent_session_id: (await parent.json()).session_id });
  assert.equal(child.status, 200, await child.clone().text());
  const grandchild = await request({ parent_session_id: (await child.json()).session_id });
  assert.equal(grandchild.status, 200, await grandchild.clone().text());
  assert.equal((await request({ parent_session_id: (await grandchild.json()).session_id })).status, 409);
  assert.equal((await request({ parent_session_id: warmId }, 'other')).status, 409);

  const anonymous: string[] = [];
  for (let i = 0; i < 7; i++) {
    const response = await request({ anonymous: true });
    assert.equal(response.status, 200, await response.clone().text());
    anonymous.push((await response.json()).session_id);
  }
  assert.equal(new Set(anonymous).size, 7);
  assert.ok(anonymous.every(id => /^[0-9a-f-]{36}$/.test(id)));
  assert.equal((await fetch(`${baseUrl}/api/sessions/${anonymous[0]}`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/api/sessions/${anonymous[6]}`)).status, 200);

  const initFailure = await request({
    excluded_computers: ['fixture-computer-u', 'fixture-computer-other'],
    session_solution_files: [
      { path: 'solution.yaml', content: 'id: creation-init-probe\nname: Creation probe\nmanifest_version: 3\nversion: 1.0.0\nlayout_type: default\nroles: [default]\n' },
      { path: 'roles/default/role.yaml', content: 'id: default\nname: Default\nversion: 1.0.0\n' },
      { path: 'roles/default/AGENTS.md.j2', content: 'Initialization probe' },
      { path: 'roles/default/init/run.sh', content: '#!/bin/sh\nexit 17\n' },
    ],
  });
  const initDetail = await initFailure.text();
  assert.equal(initFailure.status, 422, initDetail);
  assert.match(initDetail, /方案的启动准备未完成/);
  const failedSessionId = readFileSync(join(workspace, '..', 'failed-init-session'), 'utf8');
  assert.equal((await fetch(`${baseUrl}/api/sessions/${failedSessionId}`)).status, 404);
  assert.equal(existsSync(join(workspace, failedSessionId)), false);

  const counts = async () => (await (await fetch(`${baseUrl}/fixture/session-create-counts`)).json()).model_refresh as number;
  const before = await counts();
  const cold = await Promise.all(Array.from({ length: 50 }, (_, i) => request({ solution_id: 'general_chat' }, `cold-${i}`)));
  assert.equal(cold.filter(response => response.status === 200).length, 50, JSON.stringify(await Promise.all(cold.filter(r => !r.ok).map(r => r.text()))));
  assert.equal((await counts()) - before, 50);
  const repeat = await Promise.all(Array.from({ length: 50 }, (_, i) => request({ solution_id: 'general_chat' }, `cold-${i}`)));
  assert.equal(repeat.filter(response => response.status === 200).length, 50);
  assert.equal((await counts()) - before, 50, 'warm requests reused model cache');
  console.log(JSON.stringify({
    paSessions: 2, acceptedParentDepths: 3, anonymousCreated: 7, anonymousEvicted: 1, failedInitRolledBack: 1, computerExcludedBeforeInit: 1,
    coldCreated: 50, warmCreated: 50, coldModelRefreshes: 50, warmModelRefreshes: 0,
  }));
} finally {
  engine.close();
  store.close();
}
