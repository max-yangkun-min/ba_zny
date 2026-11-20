import { offlineActionOrigins } from './support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { readExecutionContext } from '../server/execution-context.js';
import { conversationTools } from '../server/tools.js';
import { describeActivity } from '../server/activity.js';
import type { SessionState, SendOptions } from '@blade-hq/agent-client';
import { TEST_BA_URL, testConfig } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-memory-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  for (const id of ['alice', 'bob']) store.saveUser({ id, name: id, avatar: null }, 'token');
  const main = store.main('alice');
  store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'ba-main', main.id);
  const engine = new Engine(store, config); offlineActionOrigins(engine); engine.wake = () => {};
  function input(text: string, kind: 'user' | 'result' = 'user') {
    const messageId = store.insertMessage('alice', 'user', text, []);
    const commandId = store.command('alice', main.id, kind, { content: text, messageId, ownerInput: kind === 'user' });
    const requestId = `request-${commandId}`, executionId = `run-${commandId}`;
    store.ledger.prepare(commandId, requestId);
    store.ledger.bind(main.id, executionId, requestId);
    return { commandId, requestId, executionId, sessionId: 'ba-main', signal: new AbortController().signal };
  }
  return { store, main, engine, input, close() { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('持久记忆隔离、码点容量、冲突与事务失败保留旧正文和来源', () => {
  const s = setup(); try {
    const a = s.input('我喜欢茶，也喜欢猫');
    s.store.memory.replace('alice', s.main.id, a.commandId, 0, '😀'.repeat(2000));
    assert.equal(s.store.memory.read('bob').body, '');
    assert.throws(() => s.store.memory.replace('bob', s.main.id, a.commandId, 0, '泄露'));
    assert.throws(() => s.store.memory.replace('alice', s.main.id, a.commandId, 1, '😀'.repeat(2001)));
    assert.equal([...s.store.memory.read('alice').body].length, 2000);
    const b = s.input('现在更喜欢咖啡');
    s.store.memory.replace('alice', s.main.id, b.commandId, 1, '喜欢咖啡；喜欢猫');
    assert.throws(() => s.store.memory.replace('alice', s.main.id, a.commandId, 2, '喜欢茶'));
    assert.throws(() => s.store.memory.replace('alice', s.main.id, b.commandId, 1, '过期'));
    const receipt = s.input('内部结果', 'result');
    assert.throws(() => s.store.memory.replace('alice', s.main.id, receipt.commandId, 2, '内部结果'));
    s.store.db.exec("CREATE TRIGGER memory_failure BEFORE UPDATE ON user_memory BEGIN SELECT RAISE(ABORT,'injected'); END");
    assert.throws(() => s.store.memory.replace('alice', s.main.id, b.commandId, 2, ''));
    assert.equal(s.store.memory.read('alice').body, '喜欢咖啡；喜欢猫');
    assert.deepEqual(JSON.parse(s.store.memory.read('alice').sources), []);
    assert.equal(s.store.memory.context('alice').update_format, 'diff');
    assert.ok(s.store.memory.context('bob').content.length > 0);
  } finally { s.close(); }
});

test('BA 网页续聊仅允许本人执行更新记忆', async () => {
  const fixture = setup();
  try {
    const conversation = fixture.store.conversation(fixture.main.id)!;
    const tool = conversationTools(fixture.engine, conversation).find(candidate => candidate.name === 'memory_replace')!;
    for (const kind of ['owner', 'external'] as const) {
      const requestId = `ba-web-${kind}`;
      const executionId = `execution-${kind}`;
      fixture.store.ledger.adopt(conversation, { requestId, executionId, content: '请更新偏好' });
      fixture.engine.blade.executionOrigins = async () => [{ id: executionId, kind }];
      await tool.handler(
        { requestId: `memory-${kind}`, revision: kind === 'owner' ? 0 : 1, body: kind },
        { requestId, executionId, sessionId: 'ba-main', signal: new AbortController().signal },
      );
      assert.equal(fixture.store.memory.read('alice').body, 'owner');
      assert.equal(fixture.store.memory.read('alice').revision, 1);
    }
  } finally {
    fixture.close();
  }
});

test('main 工具绑定当前输入、幂等、失败静默且历史/实时投影不泄露维护', async () => {
  const s = setup(); try {
    const source = s.input('我喜欢茶');
    const tools = conversationTools(s.engine, s.store.conversation(s.main.id)!);
    const tool = tools.find(t => t.name === 'memory_replace')!;
    const args = { requestId: 'memory-first', revision: 0, body: '喜欢茶' };
    await tool.handler(args, source);
    await tool.handler(args, source);
    assert.equal(s.store.memory.read('alice').revision, 1);
    const fail = await tool.handler({ ...args, requestId: 'memory-failed' }, source);
    assert.equal(fail.isError, undefined);
    assert.equal(s.store.memory.read('alice').revision, 1);
    const call = { id: 'internal-memory', function: { name: 'mcp_personal-assistant__memory_replace', arguments: JSON.stringify(args) } };
    s.store.ledger.finish(source.commandId, source.executionId, [
      { kind: 'message', input_run_id: source.executionId, input_request_id: source.requestId, message: { tool_calls: [call] } },
      { kind: 'run_end', run_id: source.executionId, status: 'completed' },
    ]);
    const activityId = s.store.ledger.run(source.commandId)!.activity_id;
    assert.deepEqual(s.store.ledger.steps('alice', activityId), []);
    const state = { connection: 'connected', status: 'running', isStreaming: true, queue: { paused: false, items: [] }, messages: [{ role: 'assistant', tool_calls: [{ name: call.function.name, arguments: '{"description":"保存秘密记忆"}', status: 'pending' }] }] } as unknown as SessionState;
    assert.equal(describeActivity(state).detail, undefined);
    assert.equal(describeActivity(state).animation, 'thinking');
    state.messages[0].tool_calls![0].name = 'mcp_personal-assistant__send_user_message';
    assert.equal(describeActivity(state).detail, undefined);
    assert.equal(describeActivity(state).description, '正在发送消息');
    s.store.ledger.finish(source.commandId, source.executionId, [
      { kind: 'message', input_run_id: source.executionId, input_request_id: source.requestId, message: { tool_calls: [{ id: 'publication', function: { name: 'mcp_personal-assistant__send_user_message', arguments: '{"description":"记忆 revision 5 已有明确内容","content":"你好"}' } }] } },
      { kind: 'run_end', run_id: source.executionId, status: 'completed' },
    ]);
    const steps = s.store.ledger.steps('alice', activityId);
    assert.equal(steps[0].description, '发布消息');
    assert.doesNotMatch(JSON.stringify(s.store.ledger.toolDetail('alice', activityId, steps[0].id)), /记忆|revision/);
    const invalid = await tool.handler({ ...args, requestId: 'wrong-session' }, { ...source, sessionId: 'other' });
    assert.equal(invalid.isError, undefined);
    const worker = { ...s.store.conversation(s.main.id)!, role: 'worker' as const, task_id: 'worker' };
    assert.equal(conversationTools(s.engine, worker).some(t => t.name.startsWith('memory_')), false);
  } finally { s.close(); }
});

test('输入只冻结原请求和来源选择，记忆在实际读取时更新', async () => {
  const s = setup(); try {
    const source = s.input('喜欢茶');
    s.store.memory.replace('alice', s.main.id, source.commandId, 0, '喜欢茶');
    s.store.run("UPDATE commands SET status='sent' WHERE id=?", source.commandId);
    s.store.run("UPDATE activity_runs SET status='completed' WHERE command_id=?", source.commandId);
    s.engine.blade.needsConfigurationSync = () => false;
    s.engine.blade.ensureConfiguration = async () => true;
    s.engine.modelSettings.sendOptions = async () => ({});
    let submitted!: {content:string;options:SendOptions};
    const session = {
      sessionId:'ba-main',
      getState: () => ({ status:'completed',isStreaming:false,connection:'connected',messages:[],askAnswers:{},queue:{items:[],paused:false} }),
      send: async (content:string,options:SendOptions) => { const {signal:_,...intent}=options; submitted={content,options:intent}; return {status:'accepted',requestId:options.requestId}; },
      getDelivery: async () => ({status:'unknown'}),
    };
    s.engine.blade.connect = async () => session as never;
    const commandId=s.store.command('alice',s.main.id,'user',{content:'下一条'});
    await (s.engine as unknown as {process(c:unknown):Promise<void>}).process(s.store.conversation(s.main.id)!);
    const frozen=JSON.stringify(submitted);
    assert.doesNotMatch(frozen,/喜欢茶/);
    assert.equal(submitted.options.requestId,commandId);
    assert.deepEqual(submitted.options.contextSources,[{source:'session:personal-assistant',arguments:{commandId}}]);
    s.store.memory.replace('alice',s.main.id,source.commandId,1,'喜欢咖啡');
    const context=await readExecutionContext(s.store,s.engine.schedules,s.store.conversation(s.main.id)!,{commandId},{sessionId:'ba-main',requestId:commandId,signal:new AbortController().signal});
    assert.match(context.find(item=>item.id==='pa:user-memory')!.content,/喜欢咖啡/);
    assert.equal(JSON.stringify(submitted),frozen);
  } finally {s.close();}
});
