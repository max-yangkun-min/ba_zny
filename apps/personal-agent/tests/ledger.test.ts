import { offlineActionOrigins } from './support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentSession, BladeClient } from '@blade-hq/agent-client';
import { Store, type ConversationRow } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { conversationTools } from '../server/tools.js';
import type { LedgerEntry } from '../server/ledger.js';
import { createRouter } from '../server/router.js';
import { testConfig, TEST_BA_URL } from './support.js';

function mockHistory(engine: Engine) {
  (engine as unknown as { readDeliveryHistory(owner: string, sessionId: string): Promise<LedgerEntry[]> }).readDeliveryHistory =
    (owner, sessionId) => engine.blade.client(owner).json('GET', `/api/sessions/${encodeURIComponent(sessionId)}/messages`);
    // These tests control messages; the real SDK/BA request projection is covered separately.
    (engine as unknown as { readRequestEvidence(owner: string, sessionId: string, requestId: string): Promise<unknown> }).readRequestEvidence = async (owner, sessionId, requestId) => {
      const entries = await (engine as unknown as { readDeliveryHistory(owner: string, sessionId: string): Promise<{ client_request_id?: string; input_run_id?: string; kind: string; message?: { role?: string } }[]> }).readDeliveryHistory(owner, sessionId);
      const input = entries.find(entry => entry.kind === 'message' && entry.message?.role === 'user' && entry.client_request_id === requestId);
      return input?.input_run_id ? { requestId, status: 'consumed', executionId: input.input_run_id } : { requestId, status: input ? 'unknown' : 'not_found' };
    };
}

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-ledger-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'token');
  store.saveUser({ id: 'bob', name: 'Bob', avatar: null }, 'token');
  const engine = new Engine(store, config); offlineActionOrigins(engine); engine.wake = () => {};
  mockHistory(engine);
  engine.blade.ensureConfiguration = async () => true;
  engine.modelSettings.sendOptions = async () => ({ model: 'test' });
  const main = store.main('alice');
  store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'main-ba', main.id);
  function input(content: string) {
    const commandId = store.command('alice', main.id, 'user', { content });
    const requestId = `request-${commandId}`, executionId = `run-${commandId}`;
    store.ledger.prepare(commandId, requestId);
    const source = store.ledger.bind(main.id, executionId, requestId);
    return { requestId, executionId, ...source };
  }
  function finish(commandId: string, status = 'completed', output = '', submitted?: { result: string; err_msg: string }) {
    const executionId = store.ledger.run(commandId)?.execution_id ?? `run-${commandId}`;
    store.ledger.finish(commandId, executionId, [{ kind: 'run_end', run_id: executionId, status, output, structured_result: submitted }]);
  }
  const reconcile = (conversation: ConversationRow, state = { isStreaming: false, status: 'completed', queue: { items: [] } }) => (engine as any).reconcile(conversation, { getState: () => state, dispose() {} });
  return { store, engine, main, input, finish, reconcile, close() { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('一条要求包含两个 worker；早于 ACK 的调用、交错返回和新输入均保持原活动归属', async () => {
  const s = setup(); try {
    const a = s.input('做无人机报告，并制作演示稿');
    const tools = conversationTools(s.engine, s.store.conversation(s.main.id)!);
    const call = (name: string, args: Record<string, unknown>) => tools.find(t => t.name === name)!.handler(args, { sessionId: 'main-ba', executionId: a.executionId, requestId: a.requestId, signal: new AbortController().signal });
    const one = await call('delegate_task', { requestId: 'delegate-one', title: '无人机报告', instruction: '调查无人机' });
    const two = await call('delegate_task', { requestId: 'delegate-two', title: '演示稿', instruction: '制作演示稿' });
    assert.equal(one.isError, undefined); assert.equal(two.isError, undefined);
    assert.equal(s.store.ledger.summaries('alice').length, 1);
    const workers = s.store.all<ConversationRow>("SELECT * FROM conversations WHERE role='worker'");
    const b = s.input('再做职场满意度问卷');
    s.finish(a.commandId, 'interrupted'); s.finish(b.commandId, 'completed', '问卷需求已确认');
    assert.equal(s.store.ledger.activity('alice', a.activityId)!.status, 'running');
    for (const worker of workers.reverse()) {
      s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', worker.id, worker.id);
      const command = s.store.get<{ id: string }>('SELECT id FROM commands WHERE conversation_id=?', worker.id)!;
      const executionId = `run-${command.id}`, requestId = `request-${command.id}`;
      s.store.ledger.prepare(command.id, requestId);
      s.store.ledger.bind(worker.id, executionId, requestId);
      const publication = await conversationTools(s.engine, s.store.conversation(worker.id)!).find(t => t.name === 'send_user_message')!.handler({ requestId: 'publish-file', attachments: [{ name: `${worker.title}.docx`, content: worker.title }] }, { sessionId: worker.id, executionId, requestId, signal: new AbortController().signal });
      assert.equal(publication.isError, undefined);
      s.finish(command.id, 'completed', '', { result: `${worker.title}已完成`, err_msg: '' });
      await s.reconcile(worker);
    }
    const old = s.store.ledger.activity('alice', a.activityId)!;
    assert.equal(old.fileIds.length, 2);
    assert.deepEqual(s.store.ledger.activity('alice', b.activityId)!.fileIds, []);
    assert.equal(old.status, 'running', '子任务已结束，仍需 main 处理回执');
    const replies = s.store.all<{ id: string; payload: string }>("SELECT id,payload FROM commands WHERE kind='result'");
    assert.equal(replies.length, 2);
    for (const reply of replies) { assert.equal(JSON.parse(reply.payload).activityId, a.activityId); s.finish(reply.id, 'completed', '已交付无人机材料'); }
    assert.equal(s.store.ledger.activity('alice', a.activityId)!.status, 'succeeded');
    assert.equal(s.store.ledger.activity('bob', a.activityId), undefined);
  } finally { s.close(); }
});

test('发布消息不依赖活动关联，关联恢复后的重试仍只发送一次', async () => {
  for (const failure of ['missing-execution', 'untracked-execution', 'history-unavailable', 'missing-answer-command']) {
    const s = setup(); try {
      const a = s.input('发布调查结论');
      const originalClient = s.engine.blade.client;
      s.engine.blade.client = (() => ({ json: async () => {
        if (failure === 'history-unavailable') throw new Error('历史服务暂不可用');
        return failure === 'missing-answer-command' ? [{ kind: 'ask_user_answer', run_id: 'continued-run', data: { tool_call_id: 'unknown-question' } }] : [];
      } })) as unknown as typeof originalClient;
      const tools = conversationTools(s.engine, s.store.conversation(s.main.id)!);
      const publish = tools.find(t => t.name === 'send_user_message')!;
      const context = { sessionId: 'main-ba', signal: new AbortController().signal, requestId: a.requestId,
        ...(failure === 'missing-execution' ? {} : { executionId: 'continued-run' }) };
      const input = { requestId: 'publish-conclusion', content: '调查已完成', attachments: [{ name: '结论.txt', content: '完整结论' }] };
      const before = s.store.all('SELECT id FROM messages').length;
      const first = await publish.handler(input, context);
      assert.equal(first.isError, undefined, failure);
      assert.equal(s.store.all('SELECT id FROM messages').length, before + 2);
      assert.equal(s.store.all('SELECT * FROM activity_publications').length, 0, '不能猜测活动归属');
      assert.equal(s.store.debugEntries('alice', s.main.id).some(e => e.kind === 'activity_link_failed'), true);
      s.engine.blade.client = originalClient;
      const retry = await publish.handler(input, { ...context, executionId: a.executionId, requestId: a.requestId });
      assert.deepEqual(retry, first, '来源恢复后仍复用发布回执');
      assert.equal(s.store.all('SELECT id FROM messages').length, before + 2);
      const fresh = await publish.handler({ requestId: 'publish-followup', content: '补充说明' }, { ...context, executionId: a.executionId, requestId: a.requestId });
      assert.equal(fresh.isError, undefined);
      assert.equal(s.store.all('SELECT * FROM activity_publications').length, 1, '正常来源继续关联活动');
      const denied = await publish.handler({ requestId: 'publish-invalid', content: '不能发送' }, { ...context, sessionId: 'other-session' });
      assert.equal(denied.isError, true);
      const controller = new AbortController(); controller.abort();
      assert.equal((await publish.handler(input, { ...context, signal: controller.signal })).isError, true);
      assert.equal(s.store.all('SELECT id FROM messages').length, before + 3);
    } finally { s.close(); }
  }
});

test('同 task 跨活动追加不重绑旧结果、文件和步骤；重启保持同一账本', async () => {
  const s = setup(); try {
    const a = s.input('亮色报告');
    const task = s.store.ledger.source.run(a, () => s.engine.delegation.delegate('alice', { title: '报告', instruction: '亮色版' }));
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    const old = s.store.get<{ id: string }>('SELECT id FROM commands WHERE conversation_id=?', worker.id)!;
    const b = s.input('改成黑色');
    s.store.ledger.source.run(b, () => s.engine.delegation.append('alice', task.id, '黑色版'));
    const fresh = s.store.get<{ id: string }>('SELECT id FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1', worker.id)!;
    const entries: LedgerEntry[] = [
      { kind: 'message', input_run_id: 'old', message: { role: 'assistant', tool_calls: [{ id: 'tool-old', function: { arguments: '{"description":"生成亮色版"}' } }] } },
      { kind: 'message', input_run_id: 'old', message: { role: 'tool', tool_call_id: 'tool-old' } },
      { kind: 'message', input_run_id: 'new', message: { role: 'assistant', tool_calls: [{ id: 'tool-new', function: { arguments: '{"description":"生成黑色版"}' } }] } },
      { kind: 'run_end', run_id: 'old', status: 'completed', structured_result: { result: '亮色版', err_msg: '' } },
      { kind: 'run_end', run_id: 'new', status: 'completed', structured_result: { result: '黑色版', err_msg: '' } },
    ];
    s.store.ledger.finish(old.id, 'old', entries); s.store.ledger.finish(fresh.id, 'new', entries);
    assert.deepEqual(s.store.ledger.steps('alice', a.activityId).map(s => s.description), ['生成亮色版']);
    assert.deepEqual(s.store.ledger.steps('alice', b.activityId).map(s => s.description), ['生成黑色版']);
    assert.equal(s.store.ledger.tasks('alice', a.activityId)[0].instruction, '亮色版');
    assert.equal(s.store.ledger.tasks('alice', b.activityId)[0].instruction, '黑色版');
    for (const [state, expected] of [['pending','waiting'],['approved','waiting'],['executing','waiting'],['rejected','stopped'],['cancelled','stopped'],['expired','failed'],['failed','failed'],['uncertain','failed'],['succeeded','succeeded']]) {
      s.store.run('INSERT OR REPLACE INTO action_approval_projection(owner,id,revision,snapshot,message_id,execution_id,state) VALUES(?,?,?,?,?,?,?)', 'alice','old-approval',1,'{}','card','old',state);
      assert.equal(s.store.ledger.tasks('alice', a.activityId)[0].status, expected, state);
      assert.equal(s.store.ledger.tasks('alice', b.activityId)[0].status, 'succeeded', '旧执行审批不能覆盖新活动');
    }
    s.store.run("DELETE FROM action_approval_projection WHERE id='old-approval'");
    await s.reconcile(worker); await s.reconcile(worker);
    assert.equal(s.store.all("SELECT id FROM commands WHERE kind='result'").length, 2);
    const reopened = new Store(s.store.directory, s.engine.config);
    assert.deepEqual(reopened.ledger.steps('alice', a.activityId), s.store.ledger.steps('alice', a.activityId));
    reopened.close();
  } finally { s.close(); }
});

test('用户输入直接 steer 已知或无账本后台执行，旧回执和运行中配置同步不挡住发送', async () => {
  for (const tracked of [false, true]) {
    const s = setup(); try {
      const a = s.input('原要求');
      s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify({ prepared: { requestId: a.requestId } }), a.commandId);
      if (!tracked) s.finish(a.commandId);
      const executionId = tracked ? a.executionId : 'background-run';
      const receipt = s.store.command('alice', s.main.id, 'result', { activityId: a.activityId, content: '旧任务结果', prepared: { requestId: 'old-receipt' } });
      s.store.run("UPDATE commands SET status='pending' WHERE id=?", receipt);
      const messageId = crypto.randomUUID();
      await createRouter(s.engine).createCaller({ owner: 'alice', engine: s.engine }).send({ requestId: messageId, content: '新要求', attachments: [] });
      const state = { isStreaming: true, status: 'running', messages: [], askAnswers: {}, queue: { items: [] }, lastRun: null };
      const sent: string[] = [];
      const session = {
        sessionId: 'main-ba', getState: () => state,
        getDelivery: async () => ({ status: 'accepted', queueStatus: 'consumed', executionId }),
        stop: async () => { assert.fail('用户 steer 不应先 stop'); },
        send: async (content: string, options: any = {}) => { const { signal: _signal, requestId, ...intent } = options; const request = { sessionId: 'main-ba', requestId, content, options: intent };  sent.push(request.requestId); return { status: 'accepted', queueStatus: 'consumed', executionId };  },
      };
      s.engine.blade.ensureConfiguration = async () => true;
      s.engine.blade.client = () => ({ sessions: { getRunResult: async () => { assert.equal(sent.length,2,'旧发件箱和新输入均交BA，不由账本扣留'); return null; } } }) as any;
      s.engine.blade.connect = async () => session as unknown as AgentSession;
      (s.engine as any).readRequestEvidence=async(_owner:string,_sid:string,requestId:string)=>requestId==='old-receipt'?{status:'not_found'}:{status:'consumed',executionId};
      await (s.engine as any).process(s.store.conversation(s.main.id));
      const newCommand=s.store.get<{id:string}>("SELECT id FROM commands WHERE json_extract(payload,'$.messageId')=?",messageId)!.id;assert.deepEqual(sent,['old-receipt',newCommand]);
      assert.equal(s.store.message('alice', messageId)!.delivery, 'sent');
      assert.equal(s.store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', receipt)!.status, 'sent');
      if (tracked) assert.equal(s.store.ledger.run(a.commandId)!.status, 'steered');
    } finally { s.close(); }
  }
});

test('用户输入幂等入账且不创建标题会话，未整理时保留原输入和正式结果', async () => {
  const s = setup(); try {
    const caller = createRouter(s.engine).createCaller({ owner: 'alice', engine: s.engine });
    const requestId = crypto.randomUUID();
    await caller.send({ requestId, content: '你好', attachments: [] });
    await caller.send({ requestId, content: '你好', attachments: [] });
    const roots = s.store.ledger.summaries('alice'); assert.equal(roots.length, 1);
    assert.equal(s.store.all("SELECT * FROM conversations WHERE role='title'").length, 0);
    const command = s.store.get<{ id: string }>("SELECT id FROM commands WHERE kind='user'")!;
    s.finish(command.id, 'completed', '你好，有什么可以帮你？');
    assert.equal(s.store.ledger.activity('alice', roots[0].id)!.markdown, '你好，有什么可以帮你？');
    assert.equal(s.store.ledger.activity('alice', roots[0].id)!.status, 'succeeded');
    assert.equal(s.store.ledger.steps('alice', roots[0].id).length, 0);
    s.store.ledger.prepare(command.id, 'record-failure-request');
    const tool = conversationTools(s.engine, s.main).find(tool => tool.name === 'record_activity')!;
    const failed = await tool.handler({ requestId: 'record-invalid-title', title: '', showInActivities: true }, { sessionId: 'main-ba', executionId: `run-${command.id}`, requestId: 'record-failure-request', signal: new AbortController().signal });
    assert.equal(failed.isError, true);
    await caller.send({ requestId: crypto.randomUUID(), content: '再解释一下', attachments: [] });
    assert.equal(s.store.messages('alice').length, 2);
    assert.equal(s.store.ledger.activity('alice', roots[0].id)!.title, '你好');
    const display = s.store.createConversation('alice', '旧整理', null, 'display');
    assert.deepEqual(conversationTools(s.engine, display), []);
  } finally { s.close(); }
});

test('原生回答沿原活动恢复，提交前的等待不会冒充完成，工具来源不能串到其他执行', () => {
  const s = setup(); try {
    const a = s.input('确认范围'); s.finish(a.commandId, 'waiting_for_input');
    s.store.run("UPDATE commands SET status='sent' WHERE id=?", a.commandId);
    const answer = s.store.command('alice', s.main.id, 'answer', { content: '是', toolCallId: 'question-one' });
    assert.equal(s.store.ledger.run(answer)!.activity_id, a.activityId);
    const source = s.store.ledger.bindAnswer(s.main.id, 'answer-run', 'question-one');
    assert.equal(source.activityId, a.activityId);
    assert.equal(s.store.ledger.bind(s.main.id, 'answer-run', a.requestId).commandId, answer, '原生恢复可能沿用输入 requestId，已绑定的物理执行优先');
    assert.throws(() => s.store.ledger.bind(s.main.id, 'wrong-run', a.requestId), /无法确认/);
    assert.equal(s.store.ledger.activity('alice', a.activityId)!.status, 'waiting');
  } finally { s.close(); }
});


test('不同执行复用动作 requestId 仍各自发布，原执行重试只发布一次', async () => {
  const s = setup(); try {
    const tool = conversationTools(s.engine, s.store.conversation(s.main.id)!).find(t => t.name === 'send_user_message')!;
    const args = { requestId: 'publish-one', content: '交付完成' };
    const first = s.input('第一份报告');
    const context = (source: typeof first) => ({ sessionId: 'main-ba', executionId: source.executionId, requestId: source.requestId, signal: new AbortController().signal });
    const a = await tool.handler(args, context(first));
    assert.deepEqual(await tool.handler(args, context(first)), a);
    const second = s.input('第二份报告');
    const b = await tool.handler(args, context(second));
    assert.notEqual(b.structuredContent!.messageId, a.structuredContent!.messageId);
    assert.equal(s.store.ledger.activity('alice', first.activityId)!.messageSequences.length, 1);
    assert.equal(s.store.ledger.activity('alice', second.activityId)!.messageSequences.length, 1);
  } finally { s.close(); }
});

test('被中断的旧回执保留待收尾且不改变原活动', async () => {
  const s = setup(); try {
    const a = s.input('旧活动');
    s.finish(a.commandId, 'completed', '已安排');
    const reply = s.store.command('alice', s.main.id, 'result', { activityId: a.activityId, content: '旧成果' });
    s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify({ activityId: a.activityId, content: '旧成果', prepared: { requestId: 'reply-request' } }), reply);
    s.engine.blade.client = () => ({ sessions: { getRunResult: async () => ({ kind: 'run_end', run_id: 'reply-run', status: 'interrupted', output: '' }) }, json: async () => [] }) as any;
    await (s.engine as any).settleLedger(s.store.conversation(s.main.id), { getState: () => ({ status: 'completed', isStreaming: false }), getDelivery: async () => ({ status: 'accepted', queueStatus: 'consumed', executionId: 'reply-run' }) });
    const retried = s.store.all<{ payload: string }>("SELECT payload FROM commands WHERE kind='result' AND status='pending'");
    assert.equal(retried.length, 0); assert.equal(JSON.parse(s.store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',reply)!.payload).activityId,a.activityId);
    assert.equal(s.store.get<{n:number}>("SELECT count(*) n FROM commands WHERE kind='result'")!.n,1);
  } finally { s.close(); }
});

test('简单确认不列为事项，实质追问保留陈述式标题；记录、分页和重启保持一致', async () => {
  const s = setup(); try {
    const acknowledgement = s.input('行吧');
    const question = s.input('为什么不派给子智能体执行？');
    s.store.insertMessage('alice', 'user', '行吧', []);
    for (const [activity, result] of [
      [acknowledgement, { title: '确认沟通结束', showInActivities: false }],
      [question, { title: '解释未委派子智能体的原因', showInActivities: true }],
    ] as const) {
      const tool = conversationTools(s.engine, s.main).find(tool => tool.name === 'record_activity')!;
      const input = { requestId: 'record-current-activity', ...result };
      const context = { sessionId: 'main-ba', executionId: activity.executionId, requestId: activity.requestId, signal: new AbortController().signal };
      const reply = await tool.handler(input, context);
      assert.equal(reply.isError, undefined);
      assert.deepEqual(reply.structuredContent, {
        activityId: activity.activityId,
        ...result,
        notice: '已记录活动，尚未向用户发送任何消息；本条输入若需要答复，用 send_user_message 发布。',
      });
      assert.deepEqual(await tool.handler(input, context), reply);
    }
    const verify = (store: Store) => {
      assert.deepEqual(store.ledger.summaries('alice').map(row => row.title), ['解释未委派子智能体的原因']);
      assert.deepEqual(store.snapshot('alice').works.map(row => row.title), ['解释未委派子智能体的原因']);
      assert.equal(store.messages('alice')[0].content, '行吧');
      assert.equal(store.ledger.directory('alice').total, 1);
      assert.deepEqual(store.ledger.directory('alice', 1, 1).items, []);
      assert.equal(store.ledger.directory('alice', 0, 10, '确认').total, 0);
      assert.equal(store.ledger.directory('bob').total, 0);
      assert.ok(store.ledger.run(acknowledgement.commandId));
      assert.equal(store.ledger.activity('alice', acknowledgement.activityId)!.title, '确认沟通结束');
    };
    verify(s.store);
    const reopened = new Store(s.store.directory, { baUrl: TEST_BA_URL });
    try { verify(reopened); } finally { reopened.close(); }
    const answeredFirst = s.input('另外，7加8是多少？');
    const mainTools = conversationTools(s.engine, s.store.conversation(s.main.id)!);
    const answeredContext = { sessionId: 'main-ba', executionId: answeredFirst.executionId, requestId: answeredFirst.requestId, signal: new AbortController().signal };
    const sentFirst = await mainTools.find(tool => tool.name === 'send_user_message')!.handler({ requestId: 'publish-7-plus-8', content: '15' }, answeredContext);
    assert.equal(sentFirst.isError, undefined);
    const recordedAfterPublish = await mainTools.find(tool => tool.name === 'record_activity')!.handler({ requestId: 'record-7-plus-8', title: '计算加法结果', showInActivities: true }, answeredContext);
    assert.equal(recordedAfterPublish.isError, undefined);
    assert.deepEqual(recordedAfterPublish.structuredContent, { activityId: answeredFirst.activityId, title: '计算加法结果', showInActivities: true });
  } finally { s.close(); }
});

test('已有 SQLite 活动表新增展示列，原记录默认保留且重复启动不改标题', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-ledger-upgrade-'));
  const db = new DatabaseSync(join(directory, 'assistant.sqlite'));
  db.exec("CREATE TABLE activity_threads(id TEXT PRIMARY KEY,owner TEXT NOT NULL,title TEXT NOT NULL,source TEXT NOT NULL,created_at TEXT NOT NULL); INSERT INTO activity_threads VALUES('old','alice','已有事项','user','2000-01-01')");
  db.close();
  try {
    for (let i = 0; i < 2; i++) {
      const store = new Store(directory, { baUrl: TEST_BA_URL });
      try {
        assert.equal(store.ledger.directory('alice').total, 1);
        assert.equal(store.ledger.summaries('alice')[0].title, '已有事项');
        assert.equal(store.get<{ listed: number }>("SELECT listed FROM activity_threads WHERE id='old'")!.listed, 1);
      } finally { store.close(); }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('活动目录在完整账本中过滤和分页，快照仍只取最近 100 项', () => {
  const s = setup(); try {
    const old = s.input('最早的无人机报告');
    s.store.run("UPDATE activity_threads SET created_at='2000-01-01T00:00:00Z' WHERE id=?", old.activityId);
    for (let i = 0; i < 100; i++) s.input(`其他活动 ${i}`);
    assert.equal(s.store.ledger.summaries('alice').length, 100);
    assert.equal(s.store.ledger.summaries('alice').some(row => row.id === old.activityId), false);
    assert.equal(s.store.ledger.directory('alice', 0, 20, '无人机').items[0].id, old.activityId);
    const last = s.store.ledger.directory('alice', 100, 20);
    assert.equal(last.total, 101); assert.deepEqual(last.items.map(row => row.id), [old.activityId]);
    assert.equal(s.store.ledger.directory('bob').total, 0);
  } finally { s.close(); }
});

test('worker 未提交结果的运行失败保留真实原因，main 失败也显示正式错误', async () => {
  const s = setup(); try {
    const root = s.input('制作报告');
    const task = s.store.ledger.source.run(root, () => s.engine.delegation.delegate('alice', { title: '报告', instruction: '生成报告' }));
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    const command = s.store.get<{ id: string }>('SELECT id FROM commands WHERE conversation_id=?', worker.id)!;
    s.store.run("UPDATE commands SET status='sent' WHERE id=?", command.id);
    s.store.ledger.finish(command.id, 'failed-worker', [{ kind: 'run_end', run_id: 'failed-worker', status: 'failed', error: '模型服务暂时不可用' }]);
    await s.reconcile(worker);
    assert.equal(s.store.task('alice', task.id)!.error, '模型服务暂时不可用');
    const receipt = s.store.get<{ payload: string }>("SELECT payload FROM commands WHERE kind='result'")!;
    assert.match(receipt.payload, /模型服务暂时不可用/);
    s.store.ledger.finish(root.commandId, root.executionId, [{ kind: 'run_end', run_id: root.executionId, status: 'failed', error: '主助手运行失败' }]);
    assert.match(s.store.ledger.activity('alice', root.activityId)!.markdown, /主助手运行失败/);
  } finally { s.close(); }
});


test('追加执行 ACK 早于新快照时不释放工具来源，持久化终止后才释放', async () => {
  const s = setup(); try {
    const task = s.engine.delegation.delegate('alice', { title: '追加执行', instruction: '继续制作' });
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    const command = s.store.get<{ id: string }>('SELECT id FROM commands WHERE conversation_id=?', worker.id)!;
    s.store.run("UPDATE commands SET status='sent' WHERE id=?", command.id);
    let released = 0;
    const session = { sessionId: 'main-ba', getState: () => ({ isStreaming: false, status: 'completed', queue: { items: [] } }), dispose: () => { released++; } };
    await (s.engine as any).reconcile(worker, session);
    assert.equal(released, 0, '旧 completed 快照不能关闭新执行需要的来源');
    s.finish(command.id, 'completed', '', { result: '已完成', err_msg: '' });
    await (s.engine as any).reconcile(worker, session);
    assert.equal(released, 1);
  } finally { s.close(); }
});


test('停止 worker 等待真实终止记录，保留已执行步骤后再释放连接', async () => {
  const s = setup(); try {
    const task = s.engine.delegation.delegate('alice', { title: '调研', instruction: '核查资料' });
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'worker-ba', worker.id);
    const command = s.store.get<{ id: string; payload: string }>('SELECT id,payload FROM commands WHERE conversation_id=?', worker.id)!;
    s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify({ ...JSON.parse(command.payload), prepared: { requestId: 'worker-request' } }), command.id);
    let ended = false, released = 0;
    const session = { sessionId: 'main-ba', getState: () => ({ isStreaming: !ended, status: ended ? 'interrupted' : 'running', queue: { items: [] } }), stop: async () => ({ status: 'stopping' }), getDelivery: async () => ({ status: 'accepted', queueStatus: 'consumed', executionId: 'worker-run' }), dispose: () => { released++; } };
    s.engine.blade.connect = async () => session as unknown as AgentSession;
    s.engine.blade.client = () => ({ sessions: { getRunResult: async () => ended ? { kind: 'run_end', run_id: 'worker-run', status: 'interrupted' } : null }, json: async () => [{kind:'message',client_request_id:'worker-request',input_run_id:'worker-run',message:{role:'user'}}, ...(ended ? [{ kind: 'message', input_run_id: 'worker-run', message: { role: 'assistant', tool_calls: [{ id: 'checked-source', function: { arguments: '{"description":"核查官方来源"}' } }] } }] : [])] }) as any;
    s.engine.delegation.stop('alice', task.id);
    await (s.engine as any).process(s.store.conversation(worker.id));
    assert.equal(s.store.task('alice', task.id)!.status, 'stopping'); assert.equal(released, 0);
    ended = true;
    await (s.engine as any).process(s.store.conversation(worker.id));
    assert.equal(s.store.task('alice', task.id)!.status, 'stopped'); assert.equal(released, 1);
    const activityId = s.store.ledger.run(command.id)!.activity_id;
    assert.deepEqual(s.store.ledger.steps('alice', activityId).map(step => step.description), ['核查官方来源']);
    assert.equal(s.store.ledger.activity('alice', activityId)!.status, 'stopped');
  } finally { s.close(); }
});


test('消息接口不含 run_end，持久结果仍能在重启及新执行期间准确结算旧活动', async () => {
  const s = setup(); try {
    const a = s.input('旧活动');
    s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify({ prepared: { requestId: a.requestId } }), a.commandId);
    const reopened = new Store(s.store.directory, s.engine.config);
    const engine = new Engine(reopened, s.engine.config); offlineActionOrigins(engine); engine.wake = () => {};
  mockHistory(engine);
    try {
      let result: LedgerEntry | null = null;
      engine.blade.client = () => ({
        sessions: { getRunResult: async (sessionId: string, runId: string) => {
          assert.equal(sessionId, 'main-ba'); assert.equal(runId, a.executionId);
          return result;
        } },
        json: async () => [{ kind: 'message', input_run_id: a.executionId, input_request_id: a.requestId, message: { role: 'assistant', tool_calls: [{ id: 'tool', function: { arguments: '{"description":"核查资料"}' } }] } }],
      }) as any;
      const session = { sessionId: 'main-ba', getState: () => ({ status: 'running', isStreaming: true }), getDelivery: async () => ({ status: 'accepted', queueStatus: 'consumed', executionId: a.executionId }) };
      const settle = () => (engine as any).settleLedger(reopened.conversation(s.main.id), session);
      await settle();
      assert.equal(reopened.ledger.activity('alice', a.activityId)!.status, 'running', '未收到持久结果不得提前完成');
      result = { kind: 'run_end', run_id: a.executionId, status: 'completed', output: '已完成旧活动' };
      await settle(); await settle();
      const activity = reopened.ledger.activity('alice', a.activityId)!;
      assert.equal(activity.status, 'succeeded');
      assert.equal(activity.markdown, '已完成旧活动');
      assert.equal(reopened.ledger.steps('alice', a.activityId).length, 1);
    } finally { engine.close(); reopened.close(); }
  } finally { s.close(); }
});


test('已绑定执行在连接失败或压缩期间仍按持久终态结算，不把空闲或其他执行当作完成', async () => {
  for (const connection of ['disconnected', 'compacting']) {
    const s = setup(); try {
      const a = s.input('AirPods 自动连接问题');
      s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify({ prepared: { requestId: a.requestId } }), a.commandId);
      const pending = s.store.command('alice', s.main.id, 'instruction', { content: '后续工作' });
      let result: LedgerEntry | null = null;
      s.engine.blade.client = () => ({
        sessions: { getRunResult: async (_session: string, runId: string) => {
          assert.equal(runId, a.executionId);
          return result;
        } }, json: async () => [],
      }) as unknown as BladeClient;
      s.engine.blade.connect = async () => {
        if (connection === 'disconnected') throw new Error('会话连接超时');
        return {
          sessionId:'main-ba',send:async()=>({status:'accepted'}),getState: () => ({ status: 'completed', isStreaming: false, activeCompaction: { status: 'streaming' },messages:[],askAnswers:{},queue:{items:[]} }),
          getDelivery: () => { throw new Error('已有执行身份不应再依赖投递回执'); },
        } as unknown as AgentSession;
      };
      const process = async () => {
        const work = (s.engine as unknown as { process(conversation: ConversationRow): Promise<void> }).process(s.store.conversation(s.main.id)!);
        if (connection === 'disconnected') await assert.rejects(work, /会话连接超时/);
        else await work;
      };
      await process();
      assert.equal(s.store.ledger.activity('alice', a.activityId)!.status, 'running');
      result = { kind: 'run_end', run_id: 'another-execution', status: 'completed' };
      await process();
      assert.equal(s.store.ledger.activity('alice', a.activityId)!.status, 'running');
      result = { kind: 'run_end', run_id: a.executionId, status: 'completed', output: '回答已发布' };
      await process(); await process();
      assert.equal(s.store.ledger.activity('alice', a.activityId)!.status, 'succeeded');
      assert.equal(s.store.ledger.activity('alice', a.activityId)!.markdown, '回答已发布');
      assert.equal(s.store.ledger.run(pending)!.status, 'pending');
      assert.equal(s.store.get<{ n: number }>('SELECT count(*) n FROM commands')!.n, 2, '结算不重发输入');
    } finally { s.close(); }
  }
});

test('已消费回执缺失执行身份时按持久用户输入恢复，未知归属不结算也不重发', async () => {
  const s = setup(); try {
    const commandId = s.store.command('alice', s.main.id, 'instruction', { content: '组织事件', prepared: { requestId: 'event-request' } });
    s.store.ledger.prepare(commandId, 'event-request');
    s.store.run("UPDATE commands SET status='sent' WHERE id=?", commandId);
    let history: LedgerEntry[] = [{ kind: 'message', client_request_id: 'other-request', input_run_id: 'other-run', message: { role: 'user' } }];
    const runs: string[] = [];
    s.engine.blade.client = () => ({
      sessions: { getRunResult: async (_session: string, run: string) => {
        runs.push(run); return { kind: 'run_end', run_id: run, status: 'completed', output: '事件已处理' };
      } }, json: async () => history,
    }) as unknown as BladeClient;
    const session = { getDelivery: async () => ({ status: 'accepted', queueStatus: 'consumed', executionId: null }) };
    const settle = () => (s.engine as unknown as { settleLedger(conversation: ConversationRow, session: unknown): Promise<void> }).settleLedger(s.store.conversation(s.main.id)!, session);
    await settle();
    assert.equal(s.store.ledger.run(commandId)!.status, 'pending');
    assert.deepEqual(runs, []);
    history = [...history, { kind: 'message', client_request_id: 'event-request', input_run_id: 'event-run', message: { role: 'user' } }];
    await settle(); await settle();
    assert.deepEqual(runs, ['event-run']);
    assert.equal(s.store.ledger.run(commandId)!.execution_id, 'event-run');
    assert.equal(s.store.ledger.run(commandId)!.status, 'completed');
    assert.equal(s.store.get<{ n: number }>('SELECT count(*) n FROM commands')!.n, 1, '恢复归属不重发已消费指令');
  } finally { s.close(); }
});

test('重启后 sent/pending 丢失回执不再永久挡住后台队列，重试保持原冻结身份', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-missing-receipt-'));
  const config = testConfig({ dataDir: directory });
  let store = new Store(directory, config);
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'token');
  const main = store.main('alice');
  store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'main-ba', main.id);
  const prepared = { sessionId: 'main-ba', requestId: 'original-request', content: '原后台资料', options: { mode: 'executing', queueWhenRunning: true } };
  const original = store.command('alice', main.id, 'instruction', { content: prepared.content, prepared });
  store.ledger.prepare(original, prepared.requestId);
  store.run("UPDATE commands SET status='sent' WHERE id=?", original);
  const later = store.command('alice', main.id, 'result', { content: '后续任务回执' });
  const activityId = store.ledger.run(original)!.activity_id;
  store.close();
  store = new Store(directory, config);
  const engine = new Engine(store, config); engine.wake = () => {};
  mockHistory(engine);
  try {
    const history: LedgerEntry[] = [];
    const sent: typeof prepared[] = [];
    const state = { isStreaming: false, status: 'completed', messages: [], askAnswers: {}, queue: { items: [], paused: false } };
    const session = {
      sessionId: 'main-ba', getState: () => state,
      getDelivery: async (requestId: string) => history.some(entry => entry.client_request_id === requestId)
        ? { status: 'accepted', queueStatus: 'consumed', executionId: `run-${requestId}` } : { status: 'not_found' },
      send: async (content: string, options: any = {}) => { const { signal: _signal, requestId, ...intent } = options; const request = { sessionId: 'main-ba', requestId, content, options: intent };
        sent.push(request);
        history.push({ kind: 'message', client_request_id: request.requestId, input_run_id: `run-${request.requestId}`, message: { role: 'user' } });
        return { status: 'accepted', queueStatus: 'consumed', executionId: `run-${request.requestId}` };
       },
    };
    engine.blade.connect = async () => session as unknown as AgentSession;
    engine.blade.ensureConfiguration = async () => true;
    engine.modelSettings.sendOptions = async () => ({ model: 'test' });
    engine.blade.client = () => ({
      json: async () => history,
      sessions: { getRunResult: async (_session: string, runId: string) => ({ kind: 'run_end', run_id: runId, status: 'completed' }) },
    }) as unknown as BladeClient;
    const process = () => (engine as unknown as { process(conversation: ConversationRow): Promise<void> }).process(store.conversation(main.id)!);
    await process();
    assert.equal(sent.length, 1, '已sent原输入的业务归属未结算，也不阻挡后续输入投递');
    assert.equal(store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', original)!.status, 'sent');
    assert.equal(sent[0].requestId,later);
    assert.deepEqual(JSON.parse(store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',original)!.payload).prepared,prepared);
    await process();
    assert.equal(sent.length,1,'已接收输入不会由本地账本状态触发重复提交');
    assert.equal(store.ledger.run(original)!.status, 'pending');
    assert.equal(store.ledger.run(original)!.activity_id, activityId);
    assert.equal(store.ledger.run(later)!.status, 'completed');
    assert.equal(store.get<{ n: number }>('SELECT count(*) n FROM commands')!.n, 2);
    assert.equal(store.get<{ n: number }>('SELECT count(*) n FROM activity_publications')!.n, 0, '恢复投递不自动发布模型文本');
  } finally { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('回执缺失先按精确请求核对历史；已消费、未知回执和历史失败均不重新提交', async () => {
  for (const kind of ['instruction', 'result'] as const) for (const evidence of ['consumed', 'unknown', 'history-failed', 'unconsumed'] as const) {
    const s = setup(); try {
      const prepared = { sessionId: 'main-ba', requestId: 'missing-receipt', content: '后台资料', options: { mode: 'executing' } };
      const command = s.store.command('alice', s.main.id, kind, { content: prepared.content, prepared });
      s.store.ledger.prepare(command, prepared.requestId);
      s.store.run("UPDATE commands SET status='sent' WHERE id=?", command);
      const history: LedgerEntry[] = [
        { kind: 'message', client_request_id: 'other-request', input_run_id: 'other-run', message: { role: 'user', content: prepared.content } },
        ...(evidence === 'consumed' ? [{ kind: 'message', client_request_id: prepared.requestId, input_run_id: 'original-run', message: { role: 'user' } }] : []),
      ];
      const runs: string[] = [];
      s.engine.blade.client = () => ({
        json: async () => { if (evidence === 'history-failed') throw new Error('历史暂不可用'); return history; },
        sessions: { getRunResult: async (_session: string, runId: string) => {
          runs.push(runId); return { kind: 'run_end', run_id: runId, status: 'completed' };
        } },
      }) as unknown as BladeClient;
      const session = { getDelivery: async () => ({ status: evidence === 'unknown' ? 'unknown' : 'not_found' }) };
      const settle = () => (s.engine as unknown as { settleLedger(conversation: ConversationRow, session: unknown): Promise<void> }).settleLedger(s.store.conversation(s.main.id)!, session);
      await settle();
      if (evidence === 'history-failed') assert.ok(JSON.stringify(s.store.debugEntries('alice',s.main.id)).includes('历史暂不可用'));
      const run = s.store.ledger.run(command)!;
      assert.equal(run.status, evidence === 'consumed' ? 'completed' : 'pending');
      assert.equal(run.execution_id, evidence === 'consumed' ? 'original-run' : null);
      assert.equal(s.store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', command)!.status, 'sent');
      assert.deepEqual(runs, evidence === 'consumed' ? ['original-run'] : []);
      assert.deepEqual(JSON.parse(s.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', command)!.payload).prepared, prepared);
    } finally { s.close(); }
  }
});

test('同 run 的两次输入按请求绑定活动，晚返回的旧工具、worker 和最终结果不串归属', () => {
  const s = setup(); try {
    const a = s.input('原报告');
    const task = s.store.ledger.source.run(a, () => s.engine.delegation.delegate('alice', { title: '原报告', instruction: '继续调查' }));
    s.store.setTask('alice', task.id, 'running');
    const command = s.store.command('alice', s.main.id, 'user', { content: '改做问卷' });
    s.store.ledger.prepare(command, 'new-input');
    const b = s.store.ledger.bind(s.main.id, a.executionId, 'new-input');
    assert.notEqual(b.activityId, a.activityId);
    assert.equal(s.store.ledger.run(a.commandId)!.status, 'steered');
    assert.equal(s.store.ledger.bind(s.main.id, a.executionId, a.requestId).commandId, a.commandId);
    assert.equal(s.store.ledger.run(a.commandId)!.status, 'steered', '晚调用不复活旧输入');
    assert.equal(s.store.ledger.bind(s.main.id, a.executionId, 'new-input').commandId, command);
    assert.throws(() => s.store.ledger.bind(s.main.id, a.executionId, 'unknown-input'), /无法确认/);
    const entries: LedgerEntry[] = [
      { kind: 'message', input_run_id: a.executionId, input_request_id: a.requestId, message: { role: 'assistant', tool_calls: [{ id: 'old', function: { arguments: '{"description":"旧报告调研"}' } }] } },
      { kind: 'message', input_run_id: a.executionId, input_request_id: 'new-input', message: { role: 'assistant', tool_calls: [{ id: 'new', function: { arguments: '{"description":"制作问卷"}' } }] } },
      { kind: 'message', input_run_id: a.executionId, message: { role: 'tool', tool_call_id: 'old' } },
      { kind: 'message', input_run_id: a.executionId, message: { role: 'tool', tool_call_id: 'new' } },
      { kind: 'run_end', run_id: a.executionId, status: 'completed', output: '问卷完成' },
    ];
    const reopened = new Store(s.store.directory, s.engine.config);
    try {
      reopened.ledger.finish(a.commandId, a.executionId, entries);
      reopened.ledger.finish(command, a.executionId, entries);
      assert.equal(reopened.ledger.run(a.commandId)!.status, 'interrupted');
      assert.equal(reopened.ledger.activity('alice', a.activityId)!.markdown, '');
      assert.equal(reopened.ledger.activity('alice', a.activityId)!.status, 'running', '原 worker 仍在原活动运行');
      assert.equal(reopened.task('alice', task.id)!.status, 'running');
      assert.equal(reopened.ledger.activity('alice', b.activityId)!.markdown, '问卷完成');
      assert.deepEqual(reopened.ledger.steps('alice', a.activityId).map(step => step.description), ['旧报告调研']);
      assert.deepEqual(reopened.ledger.steps('alice', b.activityId).map(step => step.description), ['制作问卷']);
    } finally { reopened.close(); }
  } finally { s.close(); }
});

test('没有工具回调时先恢复所有消费关系，最终输出只结算给最后输入', async () => {
  for (const connected of [true, false]) {
    const s = setup(); try {
      const a = s.input('原输入');
      const b = s.store.command('alice', s.main.id, 'user', { content: '补充要求' });
      s.store.ledger.prepare(b, 'last-input');
      for (const [id, requestId] of [[a.commandId, a.requestId], [b, 'last-input']]) s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify({ prepared: { requestId } }), id);
      s.engine.blade.client = () => ({ sessions: { getRunResult: async () => ({ kind: 'run_end', run_id: a.executionId, status: 'completed', output: '最终回复' }) }, json: async () => [{ kind: 'message', client_request_id: 'last-input', input_run_id: a.executionId, message: { role: 'user' } }] }) as unknown as BladeClient;
      const session = { getDelivery: async () => ({ status: 'accepted', queueStatus: 'consumed', executionId: a.executionId }) };
      await (s.engine as unknown as { settleLedger(conversation: ConversationRow, session?: unknown): Promise<void> }).settleLedger(s.store.conversation(s.main.id)!, connected ? session : undefined);
      assert.equal(s.store.ledger.run(a.commandId)!.status, 'interrupted');
      assert.equal(s.store.ledger.run(a.commandId)!.output, '');
      assert.equal(s.store.ledger.run(b)!.output, '最终回复');
    } finally { s.close(); }
  }
});


test('运行中追加 worker 要求直接 steer，旧 generation 结算不覆盖新结果',async()=>{
 const s=setup();try{
  const source=s.input('原设计');const task=s.store.ledger.source.run(source,()=>s.engine.delegation.delegate('alice',{title:'界面布局',instruction:'原设计'}));
  const worker=s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?',task.id)!;s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','worker-ba',worker.id);
  const original=s.store.get<{id:string}>('SELECT id FROM commands WHERE conversation_id=?',worker.id)!;s.store.ledger.prepare(original.id,'worker-original');s.store.ledger.bind(worker.id,'shared-worker-run','worker-original');s.store.run("UPDATE commands SET status='sent',payload=json_set(payload,'$.prepared',json(?)) WHERE id=?",JSON.stringify({requestId:'worker-original'}),original.id);
  s.store.ledger.source.run(s.input('保留资料修改布局'),()=>s.engine.delegation.append('alice',task.id,'保留资料修改布局'));
  const calls:string[]=[];const state={isStreaming:true,status:'running',messages:[],askAnswers:{},queue:{items:[]}};
  const session={getState:()=>state,getDelivery:async()=>({status:'accepted',queueStatus:'consumed',executionId:'shared-worker-run'}),send: async (content: string, options: any = {}) => { const { signal: _signal, requestId, ...intent } = options; const request = { sessionId: 'main-ba', requestId, content, options: intent }; calls.push(request.requestId);return{status:'accepted',queueStatus:'consumed',executionId:'shared-worker-run'} }};
  s.engine.blade.connect=async()=>session as unknown as AgentSession;s.engine.blade.ensureConfiguration=async()=>true;s.engine.blade.client=()=>({sessions:{getRunResult:async()=>null}})as any;
  const appended=s.store.get<{id:string}>('SELECT id FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1',worker.id)!.id;(s.engine as any).readRequestEvidence=async()=>({status:'consumed',executionId:'shared-worker-run'});
  await (s.engine as any).process(s.store.conversation(worker.id));assert.deepEqual(calls,[appended]);assert.equal(s.store.ledger.run(original.id)!.status,'steered');
  const next=s.store.get<{id:string}>('SELECT id FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1',worker.id)!;
  const end:LedgerEntry[]=[{kind:'run_end',run_id:'shared-worker-run',status:'completed',structured_result:{result:'保留资料的新布局',err_msg:''}}];s.store.ledger.finish(original.id,'shared-worker-run',end);await s.reconcile(worker,state);assert.equal(s.store.task('alice',task.id)!.status,'running');
  const oldReceipt=JSON.parse(s.store.get<{payload:string}>("SELECT payload FROM commands WHERE kind='result' ORDER BY rowid DESC LIMIT 1")!.payload).contextAttachments[0];
  assert.equal(oldReceipt.data.generation,1);assert.equal(oldReceipt.data.currentGeneration,2);assert.equal(oldReceipt.data.superseded,true);assert.equal(oldReceipt.data.taskStatus,'running');
  assert.match(oldReceipt.content,/旧轮次结束不表示整个任务被停止/);assert.doesNotMatch(oldReceipt.content,/未通过 submit_result/);
  s.store.ledger.finish(next.id,'shared-worker-run',end);await s.reconcile(worker);assert.equal(s.store.ledger.run(original.id)!.output,'');assert.equal(s.store.ledger.run(next.id)!.output,'保留资料的新布局');assert.equal(s.store.task('alice',task.id)!.status,'succeeded');
  const latestReceipt=JSON.parse(s.store.get<{payload:string}>("SELECT payload FROM commands WHERE kind='result' ORDER BY rowid DESC LIMIT 1")!.payload).contextAttachments[0];assert.equal(latestReceipt.data.superseded,false);assert.equal(latestReceipt.data.taskStatus,'succeeded');assert.equal(latestReceipt.data.generation,2);
  assert.equal(s.engine.delegation.stop('alice',task.id).status,'succeeded','结束目标不改写已完成工作的事实');
 }finally{s.close();}
});

test('目录分别提供工作记录与执行任务引用，可据任务引用读取并追加原工作', async () => {
  const s=setup();try{
    const source=s.input('把账本放左边、聊天放右边');
    const task=s.store.ledger.source.run(source,()=>s.engine.delegation.delegate('alice',{title:'调整账本布局',instruction:'左账右聊'}));
    const legacyId=crypto.randomUUID();s.store.run('INSERT INTO work_activities VALUES(?,?,?,?,?,?,?,?)',legacyId,'alice','旧工作记录','', 'running',JSON.stringify({taskIds:[task.id],messageSequences:[],stepIds:[],fileIds:[]}),new Date().toISOString(),new Date().toISOString());
    const tool=conversationTools(s.engine,s.main).find(t=>t.name==='query_work_records')!;
    const call=(args:Record<string,unknown>)=>tool.handler(args,{sessionId:'main-ba',requestId:source.requestId,executionId:source.executionId,signal:new AbortController().signal});
    const output=await call({kind:'directory',offset:0,limit:20,query:''});const text=(output.content[0] as {text:string}).text;
    assert.match(text,new RegExp(`activityId=${source.activityId}`));assert.match(text,new RegExp(`activityId=${legacyId}`));
    assert.equal(text.split(`taskIds=["${task.id}"]`).length-1,2);
    const inspected=await call({kind:'task',id:task.id,offset:0,limit:20,query:''});assert.equal(JSON.parse((inspected.content[0] as {text:string}).text).task.id,task.id);
    s.store.ledger.source.run(source,()=>s.engine.delegation.append('alice',task.id,'只要简单左右布局'));
    assert.equal(s.store.tasks('alice').length,1);assert.equal(s.store.get<{generation:number}>('SELECT generation FROM tasks WHERE id=?',task.id)!.generation,2);
  }finally{s.close();}
});

test('原生等待已落库后周期对账不重复拉历史或发事件，恢复完成后正常结算并携带 input_run_id 过滤', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-ledger-waiting-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'token');
  const engine = new Engine(store, config); engine.wake = () => {};
  try {
    const main = store.main('alice');
    store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'main-ba', main.id);
    const commandId = store.command('alice', main.id, 'user', { content: '确认预算范围' });
    const requestId = `request-${commandId}`, executionId = `run-${commandId}`;
    store.ledger.prepare(commandId, requestId);
    const source = store.ledger.bind(main.id, executionId, requestId);
    store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify({ content: '确认预算范围', prepared: { requestId } }), commandId);

    let runStatus: 'waiting_for_input' | 'completed' = 'waiting_for_input';
    const messagePaths: string[] = [];
    engine.blade.client = () => ({
      sessions: {
        getRunResult: async () => ({
          kind: 'run_end', run_id: executionId, status: runStatus,
          ...(runStatus === 'completed' ? { output: '预算已确认' } : {}),
        }),
      },
      jsonFromInit: async (path: string) => {
        messagePaths.push(path);
        return [{
          kind: 'message', input_run_id: executionId, input_request_id: requestId,
          message: { role: 'assistant', tool_calls: [{ id: 'ask-budget', function: { arguments: '{"description":"询问预算上限"}' } }] },
        }];
      },
    }) as unknown as BladeClient;

    const session = {
      sessionId: 'main-ba', getState: () => ({ status: runStatus, isStreaming: false }),
      getDelivery: async () => ({ status: 'accepted', queueStatus: 'consumed', executionId }),
    };
    const settle = () => (engine as unknown as { settleLedger(c: ConversationRow, s: unknown): Promise<void> }).settleLedger(store.conversation(main.id)!, session);

    await settle();
    assert.equal(store.ledger.run(commandId)!.status, 'waiting_for_input');
    assert.equal(store.ledger.activity('alice', source.activityId)!.status, 'waiting');
    assert.deepEqual(messagePaths, [`/api/sessions/main-ba/messages?input_run_id=${encodeURIComponent(executionId)}`]);

    const cursorAfterFirstWait = store.cursor('alice');
    await settle();
    await settle();
    assert.equal(messagePaths.length, 1, '已结算为 waiting_for_input 时不应每轮重复拉取 /messages');
    assert.equal(store.cursor('alice'), cursorAfterFirstWait, '状态未变时不应重复发出变更事件');

    runStatus = 'completed';
    await settle();
    assert.equal(messagePaths.length, 2);
    assert.equal(store.ledger.run(commandId)!.status, 'completed');
    assert.equal(store.ledger.activity('alice', source.activityId)!.status, 'succeeded');
    assert.equal(store.ledger.activity('alice', source.activityId)!.markdown, '预算已确认');
  } finally {
    engine.close(); store.close(); rmSync(directory, { recursive: true, force: true });
  }
});

test('停止含 steered 执行的 worker 会收敛账本并移出调度，历史残留的已停止任务也会自愈', async () => {
  const s = setup(); try {
    const task = s.engine.delegation.delegate('alice', { title: '竞品调研', instruction: '初版调研' });
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'worker-ba', worker.id);
    const first = s.store.get<{ id: string; payload: string }>('SELECT id,payload FROM commands WHERE conversation_id=?', worker.id)!;
    s.store.ledger.prepare(first.id, 'req-1');
    s.store.ledger.bind(worker.id, 'shared-run', 'req-1');
    s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify({ ...JSON.parse(first.payload), prepared: { requestId: 'req-1' } }), first.id);

    s.engine.delegation.append('alice', task.id, '补充海外市场');
    const second = s.store.get<{ id: string; payload: string }>('SELECT id,payload FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1', worker.id)!;
    s.store.ledger.prepare(second.id, 'req-2');
    s.store.ledger.consume(second.id, 'shared-run');
    s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify({ ...JSON.parse(second.payload), prepared: { requestId: 'req-2' } }), second.id);
    assert.equal(s.store.ledger.run(first.id)!.status, 'steered');

    const session = {
      sessionId: 'main-ba', getState: () => ({ isStreaming: false, status: 'interrupted', queue: { items: [] } }),
      stop: async () => ({ status: 'stopped' }),
      getDelivery: async () => ({ status: 'accepted', queueStatus: 'consumed', executionId: 'shared-run' }),
      dispose: () => {},
    };
    s.engine.blade.connect = async () => session as unknown as AgentSession;
    s.engine.blade.client = () => ({
      sessions: { getRunResult: async () => ({ kind: 'run_end', run_id: 'shared-run', status: 'interrupted' }) },
      json: async () => [],
    }) as any;

    s.engine.delegation.stop('alice', task.id);
    await (s.engine as any).process(s.store.conversation(worker.id));
    assert.equal(s.store.task('alice', task.id)!.status, 'stopped');
    assert.equal(s.store.ledger.run(first.id)!.status, 'interrupted');
    assert.equal(s.store.ledger.run(first.id)!.reported, 1);

    const checkSelected = async () => {
      const selected: string[] = [];
      const runtime = s.engine as any;
      const originalProcess = runtime.process.bind(s.engine);
      runtime.process = async (c: ConversationRow) => { selected.push(c.id); };
      try {
        Engine.prototype.wake.call(s.engine);
        await Promise.all([...runtime.inFlight]);
      } finally { runtime.process = originalProcess; }
      return selected;
    };
    assert.equal((await checkSelected()).includes(worker.id), false, '已停止的 steered 任务不应继续被调度');

    // Simulate a legacy database row where task was already marked stopped before steered was included.
    s.store.run("UPDATE activity_runs SET status='steered',reported=0 WHERE command_id=?", first.id);
    await (s.engine as any).process(s.store.conversation(worker.id));
    assert.equal(s.store.ledger.run(first.id)!.status, 'interrupted');
    assert.equal(s.store.ledger.run(first.id)!.reported, 1);
    assert.equal((await checkSelected()).includes(worker.id), false, '自愈后不再被周期调度选中');
  } finally { s.close(); }
});


test('主助手用户输入在原生等待与压缩期间可继续，旧回执不挡住发送且重试复用请求', async () => {
  for (const blocked of [
    { status: 'waiting_for_input', isStreaming: false },
    { status: 'completed', isStreaming: false, activeCompaction: { runId: 'old-compaction' } },
    { status: 'completed', isStreaming: false, compactionPending: true },
  ]) {
    const s = setup(); try {
      const receipt = s.store.command('alice', s.main.id, 'result', { content: '旧回执', prepared: { requestId: 'old-receipt' } });
      s.store.run("UPDATE commands SET status='sent' WHERE id=?", receipt);
      const commandId = s.store.command('alice', s.main.id, 'user', { content: '汪从武说：hi', pushSource: '运维Agent' });
      const requests: unknown[] = [];
      let prepares = 0;
      const state = { ...blocked, messages: [], askAnswers: {}, queue: { items: [] } };
      const session = {
        sessionId: 'main-ba', getState: () => state,
        getDelivery: async () => ({ status: 'not_found' }),
        send: async (content: string, options: any = {}) => { const { signal: _signal, requestId, ...intent } = options; const request = { sessionId: 'main-ba', requestId, content, options: intent };
          requests.push(request);
          return { status: requests.length === 1 ? 'unknown' : 'accepted', message: '接收结果未知' };
         },
        stop: async () => assert.fail('事件不能停止正在等待原生回答的执行'),
      };
      s.engine.blade.connect = async () => session as unknown as AgentSession;
      s.engine.blade.ensureConfiguration = async () => true;
      const process = () => (s.engine as unknown as { process(conversation: ConversationRow): Promise<void> }).process(s.store.conversation(s.main.id)!);
      const boardGoal = s.engine.schedules.create('alice',{title:'说明会',instruction:'核对',cron:'0 9 * * *'});
      await assert.rejects(process(), /接收结果未知/);
      const frozen = JSON.parse(s.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', commandId)!.payload).prepared;
      assert.equal(frozen.options.queueWhenRunning, false);
      assert.ok(frozen.options.contextSources.length);const sources=frozen.options.contextSources;
      s.engine.schedules.update('alice',boardGoal.id,{action:'stop'});
      assert.deepEqual(frozen.options.contextSources,sources);
      s.engine.blade.client = (() => ({ json: async () => [] })) as unknown as typeof s.engine.blade.client;
      await process();
      assert.equal(requests.length, 2);
      assert.deepEqual(requests, [frozen, frozen]);
      assert.equal(s.store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', commandId)!.status, 'sent');
      assert.equal(s.store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', receipt)!.status, 'sent');
    } finally { s.close(); }
  }
});
