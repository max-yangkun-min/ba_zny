// Process fixture for TestPersonalAgentGoalCycle: real PA SQLite, handlers and SDK providers.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { BladeClient, type AgentSession, type ToolProvider } from '@blade-hq/agent-client';
import { Store, type ConversationRow } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { conversationTools } from '../server/tools.js';
import { testConfig } from './support.js';
import { PROACTIVE_INTERVAL } from '../server/proactive.js';

const [baUrl, directory, ready] = process.argv.slice(2);
const config = testConfig({ dataDir: directory, baUrl });
const store = new Store(directory, config);
store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'fixture-token');
const engine = new Engine(store, config); engine.wake = () => {};
engine.proactive.settings.save('alice', { quietStart: '00:00', quietEnd: '00:00' });
const client = new BladeClient({ baseUrl: baUrl, token: 'fixture-token', tokenStorage: 'memory' });
const providers = new Map<string, ToolProvider>();
const goal = engine.goals.create('alice', { title: '准备行业分享', description: '先核对报告，再等新发布继续补充' }, { origin: 'user', actor: 'main', conversationId: null }, '用户要求');
store.insertMessage('alice', 'user', '请准备分享并持续跟进', []);
const at = Date.now(); engine.proactive.tick('alice', at);
let round = 0;
const check = (actionId: string | null, conclusion: string, waitingFor: string) => ({ goalId: goal.id, conclusion, nextStep: '新发布出现后继续核对', waitingFor, actionId });
async function prepare(row: { id: string; conversation_id: string; kind: string; payload: string }) {
  const conversation = store.conversation(row.conversation_id)!;
  if (!providers.has(conversation.id)) {
    store.run('UPDATE conversations SET ba_id=? WHERE id=?', conversation.id, conversation.id);
    const provider = client.connectToolProvider({ providerId: conversation.id, capability: store.decrypt(conversation.capability), tools: conversationTools(engine, conversation) });
    providers.set(conversation.id, provider); await provider.ready();
  }
  store.ledger.prepare(row.id, row.id);
  store.run("UPDATE commands SET status='sent' WHERE id=?", row.id);
  const payload = JSON.parse(row.payload), action = engine.goals.actions('alice', goal.id).items[0];
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  if (conversation.role === 'proactive') {
    assert.match(JSON.stringify(payload), /Asia\/Shanghai/);
    if (!action) {
      calls.push({ name: 'send_to_main', args: { goalId: goal.id, content: '核对行业报告，产出分享材料' } });
      calls.push({ name: 'goal_check', args: check(null, '需要核对报告，已请求主助手处理', '等待主助手安排核对') });
    }
    else {
      assert.match(JSON.stringify(payload), /上轮结论与下一步/);
      if (action.status === 'active') assert.equal(action.attempts[0].finishedAt, null);
      if (action.status === 'completed') {
        assert.equal(action.attempts[0].result, '报告已核对，引用数据可用');
        assert.equal(engine.goals.get('alice', goal.id).continuation?.waitingFor, '等待新发布');
      }
      calls.push({ name: 'goal_check', args: check(action.id, action.status === 'active' ? '原任务仍在执行' : '报告核对完成，继续关注新资料', action.status === 'active' ? '等待原任务结果' : '等待新发布') });
    }
  } else if (conversation.role === 'worker') {
    calls.push({ name: 'send_user_message', args: { content: '报告中的数据已核对。', attachments: [{ name: '分享材料.txt', content: '核对后的真实交付材料' }] } });
    calls.push({ name: 'submit_result', args: { result: '报告已核对，引用数据可用', err_msg: '' } });
  } else if (row.kind === 'result') {
    assert.equal(action.attempts[0].result, '报告已核对，引用数据可用');
    assert.match(JSON.stringify(payload), /真实结果已写回目标/);
    calls.push({ name: 'goal_action_resolve', args: { actionId: action.id, status: 'completed', summary: '报告核对完成，目标仍需持续收集新资料' } });
    calls.push({ name: 'goal_check', args: check(action.id, '报告核对完成，目标尚未完成', '等待新发布') });
  } else if (row.kind === 'user') {
    calls.push({ name: 'send_user_message', args: { content: '收到，后续继续关注新发布。' } });
  } else {
    calls.push({ name: 'delegate_task', args: { actionId: action.id, title: '核对行业报告', instruction: '核对数据并交付分享材料' } });
    calls.push({ name: 'goal_check', args: check(action.id, '已安排核对报告', '等待原任务结果') });
  }
  return { ...row, role: conversation.role, capability: store.decrypt(conversation.capability), calls: calls.map((call, i) => ({ ...call, args: { requestId: `${row.id}-${i}`, ...call.args } })) };
}
const server = createServer(async (req, res) => {
  try {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const input = raw ? JSON.parse(raw) : {};
    let output: unknown;
    if (req.url === '/tick') { engine.proactive.tick('alice', at + ++round * PROACTIVE_INTERVAL); output = { round }; }
    else if (req.url === '/next') {
      const row = store.get<any>(`SELECT * FROM commands WHERE status='pending' ${input.excludeWorker ? "AND conversation_id NOT IN (SELECT id FROM conversations WHERE role='worker')" : ''} ORDER BY rowid LIMIT 1`);
      output = row ? await prepare(row) : null;
    } else if (req.url === '/end') {
      const row = store.get<any>('SELECT * FROM commands WHERE id=?', input.commandId);
      const conversation = store.conversation(row.conversation_id)!;
      const end = input.entries.findLast((e: any) => e.kind === 'run_end' && e.run_id === input.executionId);
      assert.equal(end?.status, 'completed', JSON.stringify(input.entries));
      // The physical terminal and structured result are read from Go's persisted history.
      store.ledger.finish(row.id, input.executionId, input.entries);
      if (conversation.role === 'proactive') {
        store.run('UPDATE proactive_state SET cursor=through,command_id=NULL WHERE command_id=?', row.id);
      } else {
        await (engine as unknown as { reconcile(c: ConversationRow, s: AgentSession, release: boolean): Promise<void> }).reconcile(conversation, { getState: () => ({ status: end.status, isStreaming: false, queue: { items: [] } }) } as unknown as AgentSession, false);
      }
      output = { done: true };
    } else if (req.url === '/verify') {
      const action = engine.goals.actions('alice', goal.id).items[0];
      assert.equal(action.status, 'completed'); assert.equal(action.attempts.length, 1);
      assert.equal(action.attempts[0].result, '报告已核对，引用数据可用');
      assert.equal(engine.goals.get('alice', goal.id).status, 'active');
      assert.equal(engine.goals.get('alice', goal.id).continuation?.waitingFor, '等待新发布');
      assert.equal(store.tasks('alice').length, 1); assert.equal(store.messages('alice').length, 3);
      const file = store.messages('alice')[2].attachments[0];
      assert.equal((await store.fileBytes(file.id)).toString(), '核对后的真实交付材料');
      assert.equal(store.rules('alice').length, 0);
      const reopened = new Store(directory, config);
      try { assert.match(reopened.get<any>('SELECT continuation FROM goals WHERE id=?', goal.id).continuation, /等待新发布/); } finally { reopened.close(); }
      store.insertMessage('alice', 'user', '继续关注', []);
      store.command('alice', store.main('alice').id, 'user', { content: '继续关注' });
      output = { actionId: action.id, taskId: action.attempts[0].task.id, generation: action.attempts[0].generation };
    } else if (req.url === '/continued') {
      assert.equal(store.messages('alice').at(-1)?.content, '收到，后续继续关注新发布。');
      output = { continued: true };
    } else throw new Error('unknown route');
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(output));
  } catch (error) { res.statusCode = 500; res.end(String(error)); }
});
server.listen(0, '127.0.0.1', () => { const address = server.address() as { port: number }; writeFileSync(ready, `http://127.0.0.1:${address.port}`); });
process.on('SIGTERM', () => { for (const provider of providers.values()) provider.dispose(); engine.close(); store.close(); server.close(); });
