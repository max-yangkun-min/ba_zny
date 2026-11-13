import { offlineActionOrigins } from './support.js';
import { inputModContext } from '../server/mod-store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContextAttachment, BladeClient, AgentSession } from '@blade-hq/agent-client';
import type { SendOptions } from '@blade-hq/agent-client';
type PreparedSend={sessionId:string;requestId:string;content:string;options:SendOptions};
import { Store, type CommandRow, type ConversationRow } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';
import { deviceContext } from '../server/device-context.js';
import { testConfig } from './support.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'pa-windows-'));
  const config = testConfig({ dataDir: dir });
  const store = new Store(dir, config); const engine = new Engine(store, config); offlineActionOrigins(engine); engine.wake = () => {};
  for (const id of ['alice', 'bob']) store.saveUser({ id, name: id, avatar: null }, 'token');
  const caller = (owner = 'alice') => createRouter(engine).createCaller({ owner, engine });
  return { store, engine, caller, dir, config, close() { engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const device = { hostname: 'THIS-PC', os: 'windows' as const, arch: 'amd64' };
const client = (computers: unknown[]) => ({ computers: { listAccount: async () => ({ computers }) } }) as unknown as BladeClient;

test('Windows 来源按本机名字匹配，离线不替换其他电脑，网页消息清除旧设备上下文', async () => {
  const own = { id: 'this', label: '我的笔记本', hostname: 'THIS-PC', os: 'windows', online: false };
  const other = { id: 'other', label: '另一台电脑', hostname: 'OTHER', os: 'windows', online: true };
  const ctx = await deviceContext(client([other, own]), device);
  assert.deepEqual(ctx.data?.computer, { id: 'this', label: '我的笔记本', online: false });
  assert.equal((await deviceContext(client([other]), device)).data?.computer, null);
  assert.equal((await deviceContext(client([own, { ...own, id: 'duplicate' }]), device)).data?.computer, null);
  assert.equal((await deviceContext(client([]))).data?.client, 'web');
});

test('来源识别失败不阻断普通聊天，也不伪造用户显式选择的目标', async () => {
  const s = setup(); try {
    s.engine.blade.client = () => ({ computers: { listAccount: async () => { throw Error('directory unavailable'); } } }) as unknown as BladeClient;
    const requestId = crypto.randomUUID();
    await s.caller().send({ requestId, content: '你好', device });
    assert.equal(s.store.message('alice', requestId)!.content, '你好');
    const command = s.store.get<CommandRow>("SELECT * FROM commands WHERE owner='alice' AND kind='user'")!;
    const context = JSON.parse(command.payload).contextAttachments.find((c:ContextAttachment)=>c.id==='pa-message-device');
    assert.equal(context.data.computer, null);
    assert.equal(context.data.operationTarget, undefined);
    assert.equal(s.store.messages('alice')[0].operationTarget, undefined);
  } finally { s.close(); }
});

test('显式操作位置区分沙盒、当前电脑和其他电脑，不用来源电脑覆盖用户选择', async () => {
  const own = { ...device, id: 'own', label: '本机', online: true };
  const remote = { hostname: 'OFFICE', os: 'windows', id: 'remote', label: '办公室电脑', online: false };
  const api = client([own, remote]);
  const sandbox = await deviceContext(api, device, { kind: 'sandbox' });
  assert.equal(sandbox.data?.client, 'desktop');
  assert.equal(sandbox.data?.computer, null);
  assert.deepEqual(sandbox.data?.operationTarget, { kind: 'sandbox', label: '沙盒工作区' });
  const local = await deviceContext(api, device, { kind: 'local' });
  assert.equal((local.data?.computer as { id: string }).id, 'own');
  const other = await deviceContext(api, device, { kind: 'computer', computerId: 'remote' });
  assert.equal(other.data?.hostname, 'THIS-PC');
  assert.deepEqual(other.data?.computer, { id: 'remote', label: '办公室电脑', online: false });
  assert.equal((other.data?.operationTarget as { computerId: string }).computerId, 'remote');
  assert.match(other.content!, /离线时不自动换电脑/);
  const ambiguous = await deviceContext(client([own, { ...own, id: 'duplicate' }]), device, { kind: 'local' });
  assert.equal(ambiguous.data?.computer, null);
  await assert.rejects(deviceContext(api, device, { kind: 'computer', computerId: 'not-owned' }), /不在当前账号/);
  const failed = { computers: { listAccount: async () => { throw Error('private upstream error'); } } } as unknown as BladeClient;
  await assert.rejects(deviceContext(failed, device, { kind: 'local' }), /暂时无法核实所选电脑/);
  assert.equal((await deviceContext(failed, device, { kind: 'sandbox' })).data?.computer, null);
});

test('操作位置随消息持久化，重试不能更换目标；后续切换不改变原任务的来源', async () => {
  const s = setup(); try {
    s.engine.blade.client = owner => client(owner === 'alice' ? [{ ...device, id: 'own', label: '本机', online: true }, { ...device, hostname: 'OFFICE', id: 'office', label: '办公室电脑', online: true }] : []);
    const requestId = crypto.randomUUID();
    const selection = { kind: 'computer' as const, computerId: 'office' };
    await s.caller().send({ requestId, content: '打开记事本', device, operationTarget: selection });
    const command = s.store.get<CommandRow>("SELECT * FROM commands WHERE owner='alice' AND kind='user'")!;
    assert.equal(s.store.messages('alice')[0].operationTarget?.computerId, 'office');
    const reopened = new Store(s.dir, s.config);
    try { assert.equal(reopened.messages('alice')[0].operationTarget?.label, '办公室电脑'); }
    finally { reopened.close(); }
    await s.caller().send({ requestId, content: '打开记事本', device, operationTarget: selection });
    await assert.rejects(s.caller().send({ requestId, content: '打开记事本', device, operationTarget: { kind: 'sandbox' } }), /不能变更操作位置/);
    const count = s.store.messages('bob').length;
    await assert.rejects(s.caller('bob').send({ requestId: crypto.randomUUID(), content: '打开应用', operationTarget: selection }), /不在当前账号/);
    assert.equal(s.store.messages('bob').length, count);
    await s.caller().send({ requestId: crypto.randomUUID(), content: '整理资料', device, operationTarget: { kind: 'sandbox' } });
    const task = s.store.ledger.source.run({ activityId: s.store.ledger.run(command.id)!.activity_id, commandId: command.id }, () => s.engine.delegation.delegate('alice', { title: '打开应用', instruction: '打开记事本' }));
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    const delegated = s.store.get<CommandRow>('SELECT * FROM commands WHERE conversation_id=?', worker.id)!;
    assert.equal(JSON.parse(delegated.payload).contextAttachments.find((c:ContextAttachment)=>c.id==='pa-message-device').data.operationTarget.computerId, 'office');
    assert.equal(s.store.messages('alice').at(-1)!.operationTarget?.kind, 'sandbox');
    assert.equal(s.store.messages('bob').length, 0);
  } finally { s.close(); }
});

test('并发发送同一请求不能在电脑查询期间偷换目标，也不会重复创建消息', async () => {
  const s = setup(); try {
    let release!: () => void; let enter!: () => void;
    const wait = new Promise<void>(r => { release = r; }); const entered = new Promise<void>(r => { enter = r; });
    s.engine.blade.client = () => ({ computers: { listAccount: async () => { enter(); await wait; return { computers: [{ ...device, id: 'own', label: '本机', online: true }] }; } } }) as unknown as BladeClient;
    const requestId = crypto.randomUUID();
    const first = s.caller().send({ requestId, content: '检查位置', device, operationTarget: { kind: 'local' } });
    await entered;
    await s.caller().send({ requestId, content: '检查位置', device, operationTarget: { kind: 'sandbox' } });
    release(); await assert.rejects(first, /不能变更操作位置/);
    assert.equal(s.store.messages('alice').length, 1);
    assert.equal(s.store.messages('alice')[0].operationTarget?.kind, 'sandbox');
  } finally { s.close(); }
});

test('消息来源随命令持久化并按实际调用传播到任务与追加指令，不修改用户原文', async () => {
  const s = setup(); try {
    s.engine.blade.client = owner => client(owner === 'alice' ? [{ ...device, id: 'own', label: '我的电脑', online: true }] : []);
    const requestId = crypto.randomUUID();
    await s.caller().send({ requestId, content: '打开记事本', device });
    const command = s.store.get<CommandRow>("SELECT * FROM commands WHERE owner='alice' AND kind='user'")!;
    const payload = JSON.parse(command.payload);
    assert.equal(payload.content, '打开记事本');
    assert.equal(payload.contextAttachments.find((c:ContextAttachment)=>c.id==='pa-message-device').data.computer.id, 'own');
    assert.equal(payload.contextAttachments.find((c:ContextAttachment)=>c.id==='pa-message-device').update_format, 'diff');
    assert.equal(s.store.message('alice', requestId)!.content, '打开记事本');
    const task = s.store.ledger.source.run({ activityId: s.store.ledger.run(command.id)!.activity_id, commandId: command.id }, () => s.engine.delegation.delegate('alice', { title: '打开应用', instruction: '打开记事本' }));
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    const delegated = s.store.get<CommandRow>('SELECT * FROM commands WHERE conversation_id=?', worker.id)!;
    assert.deepEqual(new Map(JSON.parse(delegated.payload).contextAttachments.map((c:ContextAttachment)=>[c.id,c])), new Map([...payload.contextAttachments.filter((c:ContextAttachment)=>c.id!=='pa:input-interface'), inputModContext(payload.contextAttachments)!].map((c:ContextAttachment)=>[c.id,c])));
    s.store.ledger.source.run({ activityId: s.store.ledger.run(command.id)!.activity_id, commandId: command.id }, () => s.engine.delegation.append('alice', task.id, '再看窗口'));
    const appended = s.store.all<CommandRow>('SELECT * FROM commands WHERE conversation_id=? ORDER BY rowid', worker.id).at(-1)!;
    assert.deepEqual(new Map(JSON.parse(appended.payload).contextAttachments.map((c:ContextAttachment)=>[c.id,c])), new Map([...payload.contextAttachments.filter((c:ContextAttachment)=>c.id!=='pa:input-interface'), inputModContext(payload.contextAttachments)!].map((c:ContextAttachment)=>[c.id,c])));
    await s.caller().send({ requestId, content: '打开记事本', device });
    assert.equal(s.store.all("SELECT * FROM commands WHERE owner='alice' AND kind='user'").length, 1);
    await assert.rejects(s.caller().send({ requestId, content: '不同内容', device }), /不能变更内容/);
    await s.caller('bob').send({ requestId: crypto.randomUUID(), content: '你好', device });
    assert.equal(JSON.parse(s.store.get<CommandRow>("SELECT * FROM commands WHERE owner='bob' AND kind='user'")!.payload).contextAttachments.find((c:ContextAttachment)=>c.id==='pa-message-device').data.computer, null);
  } finally { s.close(); }
});

test('网页追问保留已有任务及显式电脑目标，同时更新消息来源', async () => {
  for (const fromDesktop of [false, true]) {
    const s = setup(); try {
      s.engine.blade.client = () => client([{ id: 'office', hostname: 'OFFICE', os: 'windows', label: '办公室电脑', online: true }]);
      await s.caller().send({ requestId: crypto.randomUUID(), content: '在办公室电脑打开文件', ...(fromDesktop ? { device } : {}), operationTarget: { kind: 'computer', computerId: 'office' } });
      const initial = s.store.get<CommandRow>("SELECT * FROM commands WHERE kind='user'")!;
      const task = s.store.ledger.source.run({ activityId: s.store.ledger.run(initial.id)!.activity_id, commandId: initial.id }, () => s.engine.delegation.delegate('alice', { title: '导出文件', instruction: '在办公室电脑打开文件并处理' }));
      await s.caller().send({ requestId: crypto.randomUUID(), content: '接着导出 PDF' });
      const followup = s.store.all<CommandRow>("SELECT * FROM commands WHERE kind='user' ORDER BY rowid").at(-1)!;
      s.store.ledger.source.run({ activityId: s.store.ledger.run(followup.id)!.activity_id, commandId: followup.id }, () => s.engine.delegation.append('alice', task.id, '接着导出 PDF'));
      const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
      const commands = s.store.all<CommandRow>('SELECT * FROM commands WHERE conversation_id=? ORDER BY rowid', worker.id).map(c => JSON.parse(c.payload));
      assert.equal(commands[0].contextAttachments.find((c:ContextAttachment)=>c.id==='pa-message-device').data.operationTarget.computerId, 'office');
      assert.equal(commands[1].contextAttachments.find((c:ContextAttachment)=>c.id==='pa-message-device').data.client, 'web');
      assert.equal(commands[1].contextAttachments.find((c:ContextAttachment)=>c.id==='pa-message-device').data.operationTarget, undefined);
      assert.match(commands[1].contextAttachments.find((c:ContextAttachment)=>c.id==='pa-message-device').content, /可以继续用户已明确指定目标的任务/);
      assert.equal(s.engine.delegation.get('alice', task.id)!.instruction, '在办公室电脑打开文件并处理');
      assert.equal(s.store.all('SELECT * FROM tasks').length, 1);
    } finally { s.close(); }
  }
});

test('用户只能停止自己的任务，等待投递回执时停止不会被成功回执覆盖', async () => {
  const s = setup(); try {
    const task = s.engine.delegation.delegate('alice', { title: '操作电脑', instruction: '打开应用' });
    await assert.rejects(s.caller('bob').stopTask({ taskId: task.id }), /任务不存在/);
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    const command = s.store.get<CommandRow>('SELECT * FROM commands WHERE conversation_id=?', worker.id)!;
    let release!: () => void; let enter!: () => void;
    const pending = new Promise<void>(r => { release = r; }); const entered = new Promise<void>(r => { enter = r; });
    const session = { send: async () => { enter(); await pending; return { status: 'accepted' }; } } as unknown as AgentSession;
    const delivery = (s.engine as unknown as { deliverPrepared(c: CommandRow, s: AgentSession, r: PreparedSend): Promise<void> }).deliverPrepared(command, session, { requestId: 'stop-race' } as PreparedSend);
    await entered;
    await s.caller().stopTask({ taskId: task.id }); release(); await delivery;
    assert.equal(s.store.task('alice', task.id)!.status, 'stopping');
    assert.equal(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?', command.id)!.status, 'sent');
  } finally { s.close(); }
});

test('直接操作只能停止本人可见的执行，旧按钮不停止新执行', async () => {
  const s = setup(); try {
    const main = s.store.main('alice');
    const command = s.store.command('alice', main.id, 'user', { content: '直接操作电脑' });
    s.store.ledger.prepare(command, 'request-one'); s.store.ledger.bind(main.id, 'execution-one', 'request-one');
    const stopped: string[] = [];
    let changed = false;
    s.engine.blade.connect = async () => {
      if (changed) s.store.run("UPDATE activity_runs SET execution_id='new-execution' WHERE command_id=?", command);
      return { stop: async (execution: string) => { stopped.push(execution); return { status: 'stopping' }; } } as unknown as AgentSession;
    };
    await assert.rejects(s.caller('bob').stopAssistant({ conversationId: main.id, executionId: 'execution-one' }), /操作不存在/);
    await assert.rejects(s.caller().stopAssistant({ conversationId: main.id, executionId: 'old-execution' }), /操作已变化/);
    await s.caller().stopAssistant({ conversationId: main.id, executionId: 'execution-one' });
    assert.deepEqual(stopped, ['execution-one']);
    changed = true;
    await assert.rejects(s.caller().stopAssistant({ conversationId: main.id, executionId: 'execution-one' }), /操作已变化/);
    assert.deepEqual(stopped, ['execution-one']);
  } finally { s.close(); }
});
