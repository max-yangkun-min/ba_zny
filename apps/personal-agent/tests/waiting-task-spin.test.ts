import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession, SessionState } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
import { Store, type ConversationRow } from '../server/store.js';
import { testConfig } from './support.js';

function setup(t: TestContext, status = 'completed') {
  const directory = mkdtempSync(join(tmpdir(), 'pa-waiting-spin-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'token');
  const engine = new Engine(store, config);
  const wake = engine.wake.bind(engine);
  engine.wake = () => {};
  const task = engine.delegation.delegate('alice', { title: '旧任务', instruction: '执行' });
  const conversation = store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
  const command = store.get<{ id: string }>('SELECT id FROM commands WHERE conversation_id=?', conversation.id)!.id;
  store.run("UPDATE commands SET status='sent' WHERE id=?", command);
  store.run("UPDATE activity_runs SET status='completed',reported=1 WHERE command_id=?", command);
  store.run('UPDATE conversations SET ba_id=?,status=?,error=? WHERE id=?', 'worker-ba', status, status === 'failed' ? '执行失败原因' : null, conversation.id);
  store.setTask('alice', task.id, 'waiting');
  const state = { status, errorMessage: status === 'failed' ? '执行失败原因' : null, connection: 'connected', isStreaming: false, messages: [], askAnswers: {}, queue: { items: [], paused: false } } as unknown as SessionState;
  const runtime = engine as unknown as {
    observe(c: ConversationRow, s: AgentSession): void;
    releaseConversation(c: ConversationRow, s: AgentSession): void;
    reconcile(c: ConversationRow, s: AgentSession): Promise<void>;
    observations: Map<string, { flush(): void }>;
    inFlight: Set<Promise<unknown>>;
    nextRecovery: number;
  };
  let acquired = 0; let subscribed = 0; let released = 0; let update = () => {};
  const session = { getState: () => state, subscribe: (listener: () => void) => { subscribed++; update = listener; return () => {}; }, on: () => () => {} } as unknown as AgentSession;
  engine.blade.connect = async id => {
    assert.equal(id, conversation.id); acquired++;
    if (!runtime.observations.has(id)) runtime.observe(store.conversation(id)!, session);
    return session;
  };
  engine.blade.releaseSession = () => { released++; };
  engine.blade.ensureConfiguration = async () => true;
  engine.blade.needsConfigurationSync = () => false;
  engine.feishuBots.tick = async () => {};
  runtime.nextRecovery = Infinity;
  t.after(() => { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { engine, runtime, store, task, conversation, command, state, session,
    counts: () => ({ acquired, subscribed, released }), update: () => update(),
    async wake() { wake(); for (let n = 0; runtime.inFlight.size && n < 20; n++) await Promise.all([...runtime.inFlight]); assert.equal(runtime.inFlight.size, 0); },
  };
}

for (const [status, expected] of [['completed', 'succeeded'], ['failed', 'failed'], ['interrupted', 'stopped']]) {
  test(`旧 waiting 任务随 ${status} 会话结算，多次唤醒不重复订阅或写事件`, async t => {
    const s = setup(t, status);
    await s.wake();
    assert.equal(s.store.task('alice', s.task.id)!.status, expected);
    if (status === 'failed') assert.equal(s.store.task('alice', s.task.id)!.error, '执行失败原因');
    const cursor = s.store.cursor('alice'); const counts = s.counts();
    assert.equal(counts.subscribed, 1);
    for (let n = 0; n < 4; n++) await s.wake();
    assert.deepEqual(s.counts(), counts); assert.equal(s.store.cursor('alice'), cursor);
    assert.equal(s.store.get<{ n: number }>("SELECT count(*) n FROM commands WHERE kind='result'")!.n, 0);
  });
}

test('重新观察相同持久终态不产生状态事件', t => {
  const s = setup(t); const cursor = s.store.cursor('alice');
  for (let n = 0; n < 3; n++) {
    s.runtime.observe(s.store.conversation(s.conversation.id)!, s.session);
    s.runtime.releaseConversation(s.conversation, s.session);
  }
  assert.equal(s.store.cursor('alice'), cursor);
});

for (const blocker of ['waiting_for_input', 'question-waiting', 'question-submitting', 'pending', 'running', 'steered', 'run-waiting', 'command', 'approval', 'queue-pending', 'queue-claimed', 'queue-delivering', 'streaming']) {
  test(`合法等待或未结算工作 ${blocker} 不被任务终态兜底覆盖`, async t => {
    const s = setup(t, blocker === 'waiting_for_input' ? blocker : 'completed');
    if (blocker.startsWith('question-')) s.store.insertMessage('alice', 'assistant', '请补充', [], {
      source: s.conversation.id, askUserQuestion: { toolCallId: 'question', questions: [], status: blocker === 'question-waiting' ? 'waiting' : 'submitting', answer: null },
    });
    if (['pending', 'running', 'steered'].includes(blocker)) s.store.run('UPDATE activity_runs SET status=? WHERE command_id=?', blocker, s.command);
    if (blocker === 'approval') {
      s.store.run("UPDATE activity_runs SET execution_id='run' WHERE command_id=?", s.command);
      s.store.run("INSERT INTO action_approval_projection(owner,id,revision,snapshot,message_id,execution_id,state) VALUES('alice','approval',1,'{}','message','run','pending')");
    }
    if (blocker === 'command') s.store.run("UPDATE commands SET status='pending' WHERE id=?", s.command);
    if (blocker === 'run-waiting') s.store.run("UPDATE activity_runs SET status='waiting_for_input' WHERE command_id=?", s.command);
    if (blocker.startsWith('queue-')) s.state.queue.items.push({ status: blocker.slice(6) } as SessionState['queue']['items'][number]);
    if (blocker === 'streaming') s.state.isStreaming = true;
    await s.runtime.reconcile(s.store.conversation(s.conversation.id)!, s.session);
    assert.equal(s.store.task('alice', s.task.id)!.status, 'waiting');
  });
}


test('终态重复快照不自行唤醒，真实状态变化仍触发结算', t => {
  const s = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let wakes = 0;
  s.engine.wake = () => { wakes++; };
  s.runtime.observe(s.store.conversation(s.conversation.id)!, s.session);
  const cursor = s.store.cursor('alice');
  for (let n = 0; n < 4; n++) { s.update(); t.mock.timers.tick(500); }
  assert.equal(wakes, 0);
  assert.equal(s.store.cursor('alice'), cursor);
  s.state.status = 'waiting_for_input'; s.update();
  assert.equal(wakes, 1);
  s.state.status = 'completed'; s.update();
  assert.equal(wakes, 2);
});

test('晚到执行只回执一次，随后唤醒不重复订阅，追加输入保留原任务与会话', async t => {
  const s = setup(t);
  s.store.run('UPDATE activity_runs SET reported=0,result=? WHERE command_id=?', JSON.stringify({ result: '执行完成', err_msg: '' }), s.command);
  await s.wake();
  assert.equal(s.store.task('alice', s.task.id)!.status, 'succeeded');
  assert.equal(s.store.ledger.run(s.command)!.reported, 1);
  const results = () => s.store.all<{ conversation_id: string; payload: string }>("SELECT conversation_id,payload FROM commands WHERE kind='result'");
  assert.equal(results().length, 1);
  assert.equal(results()[0].conversation_id, s.store.main('alice').id);
  assert.equal(JSON.parse(results()[0].payload).contextAttachments.at(-1).data.commandId, s.command);
  // The main recipient is outside this controlled worker fixture.
  s.store.run("UPDATE commands SET status='sent' WHERE kind='result'");
  await s.wake();
  assert.equal(results().length, 1); assert.equal(s.counts().subscribed, 1);
  s.engine.delegation.append('alice', s.task.id, '继续验证');
  assert.equal(s.store.task('alice', s.task.id)!.status, 'queued');
  assert.equal(s.store.conversation(s.conversation.id)!.ba_id, 'worker-ba');
  assert.ok(s.store.get("SELECT id FROM commands WHERE conversation_id=? AND status='pending'", s.conversation.id));
});


test('同类 running 遗留任务可结算，失败无错误详情时提供业务原因', async t => {
  const s = setup(t, 'failed');
  s.state.errorMessage = null;
  s.store.run('UPDATE conversations SET error=NULL WHERE id=?', s.conversation.id);
  s.store.setTask('alice', s.task.id, 'running');
  await s.wake();
  const task = s.store.task('alice', s.task.id)!;
  assert.equal(task.status, 'failed');
  assert.match(task.error!, /执行未能完成/);
});
