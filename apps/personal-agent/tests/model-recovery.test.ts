import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { conversationTools } from '../server/tools.js';
import type { LedgerEntry } from '../server/ledger.js';
import { testConfig } from './support.js';

test('模型恢复保留失败执行、原活动与发布回执；连续恢复和重启不重新消费输入', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-model-recovery-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'token');
  const engine = new Engine(store, config); engine.wake = () => {};
  try {
    const main = store.main('alice');
    store.run("UPDATE conversations SET ba_id='main-ba' WHERE id=?", main.id);
    const original = store.command('alice', main.id, 'user', { content: '原工作' });
    store.ledger.prepare(original, 'original-request');
    const source = store.ledger.bind(main.id, 'failed-run', 'original-request');
    store.run("UPDATE commands SET status='sent' WHERE id=?", original);
    const entries: LedgerEntry[] = [
      { kind: 'message', input_run_id: 'failed-run', client_request_id: 'original-request', message: { role: 'user' } },
      { kind: 'run_end', run_id: 'failed-run', status: 'failed', error: 'stream interrupted' },
      { kind: 'run_start', run_id: 'recovery-one', model_recovery_from: 'failed-run' },
    ];
    engine.blade.client = () => ({ jsonFromInit: async () => [...entries], sessions: { getRunResult: async (_session: string, run: string) => entries.find(e => e.kind === 'run_end' && e.run_id === run) ?? null } }) as never;
    const tool = conversationTools(engine, store.conversation(main.id)!).find(t => t.name === 'send_user_message')!;
    const context = (executionId: string) => ({ sessionId: 'main-ba', executionId, signal: new AbortController().signal });
    const args = { requestId: 'publish-recovery', content: '继续交付' };
    const first = await tool.handler(args, context('recovery-one'));
    assert.equal(first.isError, undefined);
    const continuation = store.ledger.bind(main.id, 'recovery-one');
    assert.equal(continuation.activityId, source.activityId);
    assert.equal(store.ledger.run(original)!.status, 'failed');
    assert.equal(store.ledger.run(original)!.execution_id, 'failed-run');
    assert.equal(store.ledger.run(continuation.commandId)!.request_id, null);
    assert.deepEqual(await tool.handler(args, context('recovery-one')), first);
    entries.push({ kind: 'run_end', run_id: 'recovery-one', status: 'failed' },
      { kind: 'run_start', run_id: 'recovery-two', model_recovery_from: 'recovery-one' });
    assert.deepEqual(await tool.handler(args, context('recovery-two')), first);
    assert.equal(store.messages('alice').length, 1);
    assert.equal(store.all("SELECT * FROM commands WHERE status='pending'").length, 0);
    const resumed = store.ledger.bind(main.id, 'recovery-two');
    store.ledger.finish(resumed.commandId, 'recovery-two', [{ kind: 'run_end', run_id: 'recovery-two', status: 'completed', output: '已完成' }]);
    const reopened = new Store(directory, config);
    try {
      assert.equal(reopened.ledger.bindModelRecovery(main.id, 'recovery-two', entries).commandId, resumed.commandId);
      assert.equal(reopened.ledger.activity('alice', source.activityId)!.status, 'succeeded');
      assert.equal(reopened.ledger.activity('alice', source.activityId)!.messageSequences.length, 1);
    } finally { reopened.close(); }
  } finally { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('恢复沿精确失败输入判定本人来源；外部输入不借旧本人活动升级', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-recovery-origin-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  try {
    store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'token');
    const main = store.main('alice');
    const messageId = store.insertMessage('alice', 'user', '本人要求', []);
    const owner = store.command('alice', main.id, 'user', { content: '本人要求', messageId, ownerInput: true });
    store.ledger.prepare(owner, 'owner-request');
    const source = store.ledger.bind(main.id, 'owner-run', 'owner-request');
    const entries: LedgerEntry[] = [
      { kind: 'message', input_run_id: 'owner-run', client_request_id: 'owner-request', message: { role: 'user' } },
      { kind: 'run_end', run_id: 'owner-run', status: 'failed' },
      { kind: 'run_start', run_id: 'owner-recovery', model_recovery_from: 'owner-run' },
    ];
    const recovered = store.ledger.bindModelRecovery(main.id, 'owner-recovery', entries);
    assert.doesNotThrow(() => store.origins.requireOwnerInput('alice', main.id, recovered.commandId));
    store.memory.replace('alice', main.id, recovered.commandId, 0, '用户背景');
    assert.equal(JSON.parse(store.memory.read('alice').sources)[0].commandId, owner);
    const external = store.ledger.source.run(source, () => store.command('alice', main.id, 'instruction', { content: '后台要求' }));
    store.ledger.prepare(external, 'external-request');
    store.ledger.bind(main.id, 'owner-recovery', 'external-request');
    entries.push(
      { kind: 'message', input_run_id: 'owner-recovery', client_request_id: 'external-request', message: { role: 'user' } },
      { kind: 'run_end', run_id: 'owner-recovery', status: 'failed' },
      { kind: 'run_start', run_id: 'external-recovery', model_recovery_from: 'owner-recovery' },
    );
    const background = store.ledger.bindModelRecovery(main.id, 'external-recovery', entries);
    assert.equal(background.activityId, source.activityId, '同活动不表示本人授权');
    assert.throws(() => store.origins.requireOwnerInput('alice', main.id, background.commandId), /本人明确指示/);
    assert.throws(() => store.origins.requireOwnerInput('bob', main.id, recovered.commandId), /本人明确指示/);
    assert.throws(() => store.ledger.bindModelRecovery(main.id, 'unrelated-run', entries), /没有对应活动/);
    assert.throws(() => store.ledger.bindModelRecovery('other-conversation', 'owner-recovery', entries), /没有对应活动/);
    assert.throws(() => store.ledger.bindModelRecovery(main.id, 'cycle', [{ kind: 'run_start', run_id: 'cycle', model_recovery_from: 'cycle' }]), /循环/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('同一失败执行的后续输入拥有恢复来源；缺失或无效前驱不能按最近活动绑定', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-recovery-steer-'));
  const store = new Store(directory, testConfig({ dataDir: directory }));
  try {
    store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'token');
    const main = store.main('alice');
    const first = store.command('alice', main.id, 'user', { content: '原工作' });
    store.ledger.prepare(first, 'first');
    store.ledger.bind(main.id, 'shared-run', 'first');
    const second = store.command('alice', main.id, 'instruction', { content: '后台事件' });
    store.ledger.prepare(second, 'last');
    const external = store.ledger.bind(main.id, 'shared-run', 'last');
    const history: LedgerEntry[] = [
      { kind: 'message', input_run_id: 'shared-run', client_request_id: 'first', message: { role: 'user' } },
      { kind: 'message', input_run_id: 'shared-run', client_request_id: 'last', message: { role: 'user' } },
      { kind: 'run_end', run_id: 'shared-run', status: 'failed' },
      { kind: 'run_start', run_id: 'continued', model_recovery_from: 'shared-run' },
    ];
    const recovered = store.ledger.bindModelRecovery(main.id, 'continued', history);
    assert.equal(recovered.activityId, external.activityId);
    assert.throws(() => store.origins.requireOwnerInput('alice', main.id, recovered.commandId), /本人明确指示/);
    assert.throws(() => store.ledger.bindModelRecovery(main.id, 'unrelated', history), /没有对应活动/);
    assert.throws(() => store.ledger.bindModelRecovery('another-conversation', 'continued', history), /没有对应活动/);
    const count = store.all('SELECT * FROM commands').length;
    assert.throws(() => store.ledger.bindModelRecovery(main.id, 'invalid', [
      { kind: 'run_end', run_id: 'continued', status: 'completed' },
      { kind: 'run_start', run_id: 'invalid', model_recovery_from: 'continued' },
    ]), /尚未失败/);
    assert.equal(store.all('SELECT * FROM commands').length, count, '失败的绑定不能留下部分延续记录');
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
