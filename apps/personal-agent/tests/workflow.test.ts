import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type ServerResponse } from 'node:http';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTRPCClient, httpBatchLink } from '@trpc/client';
import type { AppRouter } from '../server/router.js';
import { BladeRuntime } from '../server/blade.js';
import { BladeClient, type AgentSession } from '@blade-hq/agent-client';
import { MAIN_TOOLS, conversationTools } from '../server/tools.js';
import { Store, type ConversationRow } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { testConfig, TEST_BA_URL } from './support.js';
import { cleanupExpiredAuthorizations } from '../server/connector-authorization.js';

process.argv.push('--no-listen');
const { createApp } = await import('../server/index.js');

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'personal-agent-test-'));
  const { app, store, engine } = await createApp(testConfig({ dataDir: directory, publicUrl: 'http://localhost:5173' }));
  engine.wake = () => {};
  engine.blade.ensureProvider = async () => {};
  engine.modelSettings.catalog = async () => ({ default: 'test-model', models: [{ id: 'test-model', label: 'test-model' }] });
  for (const owner of ['alice', 'bob']) store.saveUser({ id: owner, name: owner, avatar: null }, `test-${owner}-secret`);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const cookie = store.login('alice');
  const client = createTRPCClient<AppRouter>({ links: [httpBatchLink({ url: `${address}/api/trpc`, headers: { Cookie: `pa_session=${cookie}`, Origin: 'http://localhost:5173' } })] });
  async function mcp(conversationId: string, method: string, params: unknown, signal: AbortSignal = new AbortController().signal): Promise<any> {
    const conversation = store.conversation(conversationId)!;
    if (!conversation.ba_id) store.run('UPDATE conversations SET ba_id=? WHERE id=?', `test-${conversationId}`, conversationId);
    const tools = conversationTools(engine, conversation);
    if (method === 'tools/list') return { result: { tools: tools.map(({ handler, ...definition }) => definition) } };
    const input = params as { name: string; arguments: Record<string, unknown> };
    const tool = tools.find(t => t.name === input.name)!;
    return { result: await tool.handler(input.arguments, { sessionId: store.conversation(conversationId)!.ba_id!, signal }) };
  }
  return { app, store, engine, client, mcp, address, cookie, directory, close: async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('创建 BA 会话前注册的工具用最新会话读取附件，重试幂等且拒绝错误来源和重置后的调用', async () => {
  const s = await setup();
  try {
    const conversation = s.store.main('alice');
    const tool = conversationTools(s.engine, conversation).find(t => t.name === 'send_user_message')!;
    assert.equal(conversation.ba_id, null);
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'created-ba', conversation.id);
    const requests: string[] = [];
    s.engine.blade.client = () => ({
      fetch: async (_method: string, path: string) => {
        requests.push(path);
        return new Response('generated report');
      },
    }) as unknown as BladeClient;
    const context = { sessionId: 'created-ba', signal: new AbortController().signal };
    const input = { requestId: 'first-path-publish', attachments: [{ name: 'report.txt', path: 'report.txt' }] };
    assert.equal((await tool.handler(input, { ...context, sessionId: 'other-ba' })).isError, true);
    assert.deepEqual(requests, []);
    const published = await tool.handler(input, context);
    assert.equal(published.isError, undefined);
    assert.deepEqual(requests, ['/api/sessions/created-ba/files/report.txt']);
    const messages = s.store.messages('alice');
    assert.equal(messages.length, 1);
    assert.equal((await s.store.fileBytes(messages[0].attachments[0].id)).toString(), 'generated report');
    assert.deepEqual(await tool.handler(input, context), published);
    assert.equal(requests.length, 1);
    assert.equal(s.store.messages('alice').length, 1);
    assert.equal((await tool.handler({ ...input, requestId: 'next-path-publish' }, context)).isError, undefined);
    assert.equal(requests.length, 2);
    await s.store.reset('alice');
    assert.equal((await tool.handler(input, context)).isError, true);
    assert.equal(requests.length, 2);
    assert.deepEqual(s.store.messages('alice'), []);
  } finally { await s.close(); }
});

test('任务按最近更新时间排序，更新旧任务后排在新建任务之前', async () => {
  const s = await setup();
  try {
    const old = s.engine.delegation.delegate('alice', { title: '旧任务', instruction: '执行' });
    const recent = s.engine.delegation.delegate('alice', { title: '新任务', instruction: '执行' });
    s.store.run('UPDATE tasks SET created_at=?,updated_at=? WHERE id=?', '2026-10-09T00:00:00.000Z', '2026-10-10T09:00:00.000Z', old.id);
    s.store.run('UPDATE tasks SET created_at=?,updated_at=? WHERE id=?', '2026-10-10T00:00:00.000Z', '2026-10-10T08:00:00.000Z', recent.id);
    assert.deepEqual(s.store.tasks('alice').map(task => task.id), [old.id, recent.id]);
  } finally { await s.close(); }
});

test('引用任务消息的用户回复仍只进入主会话；普通 BA 输出不进入用户时间线', async () => {
  const s = await setup();
  try {
    const task = s.engine.delegation.delegate('alice', { title: '调研', instruction: '调研需求' });
    const worker = s.store.get<{ id: string }>('SELECT id FROM conversations WHERE task_id=?', task.id)!;
    const published = await s.mcp(worker.id, 'tools/call', { name: 'send_user_message', arguments: { requestId: 'publish-0001', content: '请补充范围' } });
    const messageId = published.result.structuredContent.messageId;
    s.store.debug('alice', worker.id, 'assistant', { content: '仅供内部查看' });
    await s.client.send.mutate({ requestId: crypto.randomUUID(), content: '看 TypeScript', attachments: [], replyTo: messageId });
    const inputs = s.store.all<{ conversation_id: string }>("SELECT conversation_id FROM commands WHERE kind='user'");
    assert.deepEqual(inputs.map(i => i.conversation_id), [s.store.main('alice').id]);
    s.engine.blade.connect = async () => ({} as AgentSession);
    const timeline = (await s.client.snapshot.query()).messages;
    assert.deepEqual(timeline.map(m => m.content), ['请补充范围', '看 TypeScript']);
    assert.equal(timeline.some(m => 'source' in m || 'taskId' in m), false);
  } finally { await s.close(); }
});

test('消息与委派工具重试幂等；相同 requestId 的不同参数被拒绝', async () => {
  const s = await setup();
  try {
    const main = s.store.main('alice');
    const call = { name: 'delegate_task', arguments: { requestId: 'delegate-0001', title: '调研', instruction: '输出方案' } };
    const [a, b] = await Promise.all([s.mcp(main.id, 'tools/call', call), s.mcp(main.id, 'tools/call', call)]);
    assert.equal(a.result.structuredContent.task.id, b.result.structuredContent.task.id);
    assert.equal(s.store.tasks('alice').length, 1);
    const message = { name: 'send_user_message', arguments: { requestId: 'publish-0001', content: '方案', attachments: [{ name: '方案.md', content: '# 方案', mime: 'text/markdown' }] } };
    const first = await s.mcp(main.id, 'tools/call', message); const second = await s.mcp(main.id, 'tools/call', message);
    assert.equal(first.result.structuredContent.messageId, second.result.structuredContent.messageId);
    assert.equal(s.store.messages('alice').length, 2);
    assert.equal(s.store.tasks('alice')[0].status, 'queued');
    const bad = await s.mcp(main.id, 'tools/call', { ...message, arguments: { ...message.arguments, content: '另一件事' } });
    assert.equal(bad.result.isError, true);
    const requestId = crypto.randomUUID();
    await s.client.send.mutate({ requestId, content: '用户输入', attachments: [] });
    await s.client.send.mutate({ requestId, content: '用户输入', attachments: [] });
    assert.equal(s.store.messages('alice').filter(m => m.role === 'user').length, 1);
  } finally { await s.close(); }
});

test('任务会话只有消息工具，停止后不能发布；不能操作其他用户的任务或文件', async () => {
  const s = await setup();
  try {
    const task = s.engine.delegation.delegate('alice', { title: '任务', instruction: '执行' });
    const worker = s.store.get<{ id: string }>('SELECT id FROM conversations WHERE task_id=?', task.id)!;
    const tools = await s.mcp(worker.id, 'tools/list', {});
    assert.deepEqual(tools.result.tools.map((t: any) => t.name).sort(), ['send_user_message', 'list_connectors', 'request_connector_connection', 'get_email_identity', 'send_email', 'get_email_delivery', 'schedule_stop'].sort());
    assert.equal(tools.result.tools[0].inputSchema.$schema, 'https://json-schema.org/draft/2020-12/schema');
    const other = s.engine.delegation.delegate('bob', { title: '其他人的任务', instruction: '执行' });
    const main = s.store.main('alice');
    const denied = await s.mcp(main.id, 'tools/call', { name: 'stop_task', arguments: { requestId: 'stop-bob-001', taskId: other.id } });
    assert.equal(denied.result.isError, true); assert.equal(s.store.task('bob', other.id)!.status, 'queued');
    const privateFile = await s.store.saveFile('bob', '私有.txt', 'text/plain', Buffer.from('private'), s.store.main('bob').id);
    const fileResponse = await fetch(`${s.address}/api/files/${privateFile.id}`, { headers: { Cookie: `pa_session=${s.cookie}` } });
    assert.equal(fileResponse.status, 404);
    s.engine.delegation.stop('alice', task.id);
    const stopped = await s.mcp(worker.id, 'tools/call', { name: 'send_user_message', arguments: { requestId: 'after-stop1', content: '不能发布' } });
    assert.equal(stopped.result.isError, true); assert.equal(s.store.messages('alice').length, 0);
    const stopRoute = await fetch(`${s.address}/api/tasks/${task.id}/stop`, { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: `pa_session=${s.cookie}` } });
    assert.equal(stopRoute.status, 404);
  } finally { await s.close(); }
});

test('已完成任务可追加且复用执行会话；已停止任务不能追加', async () => {
  const s = await setup();
  try {
    const task = s.engine.delegation.delegate('alice', { title: '任务', instruction: '第一轮' });
    const before = s.store.get<{ id: string }>('SELECT id FROM conversations WHERE task_id=?', task.id)!.id;
    s.store.setTask('alice', task.id, 'succeeded');
    const appended = s.engine.delegation.append('alice', task.id, '补充第二轮');
    assert.equal(appended.status, 'queued');
    assert.equal(s.store.get<{ id: string }>('SELECT id FROM conversations WHERE task_id=?', task.id)!.id, before);
    s.engine.delegation.stop('alice', task.id);
    assert.throws(() => s.engine.delegation.append('alice', task.id, '不能追加'), /任务已停止/);
  } finally { await s.close(); }
});

test('登录回调受 state 与来源保护；HTTP MCP 入口已删除且附件作为下载交付', async () => {
  const s = await setup();
  try {
    const start = await fetch(`${s.address}/api/auth/start`, { method: 'POST', headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(start.status, 200);
    const auth = await start.json() as { url: string; state: string };
    assert.equal(new URL(auth.url).origin, TEST_BA_URL);
    assert.equal(new URL(auth.url).searchParams.get('client_origin'), 'http://localhost:5173');
    assert.ok(start.headers.get('set-cookie')?.includes('HttpOnly'));
    assert.equal((await fetch(`${s.address}/api/auth/start`, { method: 'POST', headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await fetch(`${s.address}/api/auth/complete`, { method: 'POST', headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' }, body: JSON.stringify({ state: 'wrong', code: 'wrong' }) })).status, 400);
    assert.equal((await fetch(`${s.address}/api/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' }, body: '{}' })).status, 404);
    const file = await s.store.saveFile('alice', 'artifact.html', 'text/html', Buffer.from('<script>document.cookie</script>'), s.store.main('alice').id);
    const response = await fetch(`${s.address}/api/files/${file.id}`, { headers: { Cookie: `pa_session=${s.cookie}`, Connection: 'close' } });
    assert.equal(response.status, 200); assert.match(response.headers.get('content-disposition')!, /^attachment/); assert.match(response.headers.get('content-security-policy')!, /sandbox/);
    assert.equal(await response.text(), '<script>document.cookie</script>');
  } finally { await s.close(); }
});

test('重启后持久时间线、附件与主会话保持不变；凭据加密保存', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'personal-agent-persist-'));
  try {
    let store = new Store(directory, { baUrl: TEST_BA_URL }); store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'sensitive-token');
    const main = store.main('alice'); const cookie = store.login('alice');
    const file = await store.saveFile('alice', 'test.txt', 'text/plain', Buffer.from('snapshot'), store.main('alice').id);
    store.insertMessage('alice', 'assistant', '已完成', [file]); store.event('alice');
    assert.notEqual(store.get<{ token: string }>('SELECT token FROM users WHERE id=?', 'alice')!.token, 'sensitive-token');
    store.close(); store = new Store(directory, { baUrl: TEST_BA_URL });
    assert.equal(store.token('alice'), 'sensitive-token'); assert.equal(store.authenticate(cookie), 'alice');
    assert.equal(store.main('alice').id, main.id); assert.equal(store.messages('alice').length, 1); assert.equal((await store.fileBytes(file.id)).toString(), 'snapshot'); store.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('实时事件流可重放游标后的变更并继续推送，隔离其他用户事件', async () => {
  const s = await setup(); const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(), 5000);
  try {
    const cursor = s.store.event('alice');
    s.store.event('bob');
    const replay = s.store.event('alice', 'debug');
    const url = `${s.address}/api/trpc/changes?input=${encodeURIComponent(JSON.stringify({ lastEventId: String(cursor) }))}`;
    const response = await fetch(url, { headers: { Cookie: `pa_session=${s.cookie}` }, signal: abort.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type')!, /text\/event-stream/);
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    const reader = response.body!.getReader(); let stream = '';
    const until = async (fragment: string) => {
      while (!stream.includes(fragment)) { const chunk = await reader.read(); assert.equal(chunk.done, false); stream += new TextDecoder().decode(chunk.value); }
    };
    await until(`id: ${replay}`);
    assert.match(stream, /"kind":"debug"/);
    const live = s.store.event('alice');
    await until(`id: ${live}`);
    assert.match(stream, /"kind":"state"/);
    assert.equal(stream.includes(`id: ${cursor + 1}\n`), false);
    abort.abort(); await reader.cancel().catch(() => {});
  } finally { clearTimeout(deadline); abort.abort(); await s.close(); }
});


test('委派和追加可转交用户附件，执行对话获得独立上传输入且不能引用其他用户文件', async () => {
  const s = await setup();
  try {
    const file = await s.store.saveFile('alice', '输入.txt', 'text/plain', Buffer.from('输入资料'), s.store.main('alice').id);
    const main = s.store.main('alice');
    const created = await s.mcp(main.id, 'tools/call', { name: 'delegate_task', arguments: { requestId: 'forward-file-001', title: '读附件', instruction: '读取附件', attachments: [file.id] } });
    const taskId = created.result.structuredContent.task.id;
    const worker = s.store.get<{ id: string }>('SELECT id FROM conversations WHERE task_id=?', taskId)!;
    const first = s.store.get<{ payload: string }>('SELECT payload FROM commands WHERE conversation_id=?', worker.id)!;
    assert.deepEqual(JSON.parse(first.payload).attachments, [file.id]);
    await s.mcp(main.id, 'tools/call', { name: 'append_task', arguments: { requestId: 'forward-file-002', taskId, instruction: '再读一次', attachments: [file.id] } });
    const commands = s.store.all<{ payload: string }>('SELECT payload FROM commands WHERE conversation_id=?', worker.id);
    assert.equal(commands.length, 2); assert.deepEqual(JSON.parse(commands[1].payload).attachments, [file.id]);
    const otherFile = await s.store.saveFile('bob', '私有.txt', 'text/plain', Buffer.from('不能交付'), s.store.main('bob').id);
    const denied = await s.mcp(main.id, 'tools/call', { name: 'delegate_task', arguments: { requestId: 'forward-file-003', title: '禁止读取', instruction: '不能访问', attachments: [otherFile.id] } });
    assert.equal(denied.result.isError, true); assert.equal(s.store.tasks('alice').length, 1);
  } finally { await s.close(); }
});


test('BA 上传返回路径兼容目录内新文件名、完整去重路径和绝对路径', async () => {
  const s = await setup();
  try {
    const file = await s.store.saveFile('alice', '输入.txt', 'text/plain', Buffer.from('资料'), s.store.main('alice').id);
    const conversation = s.store.main('alice');
    for (const [returned, expected] of [['fresh.txt', 'uploads/fresh.txt'], ['uploads/fresh (1).txt', 'uploads/fresh (1).txt'], ['/root/files/fresh.txt', '/root/files/fresh.txt']]) {
      s.engine.blade.client = (() => ({ sessions: { uploadFiles: async () => ({ failed: [], uploaded: [returned], results: [{ index: 0, path: returned }] }) } })) as any;
      assert.equal(await s.engine.blade.upload(conversation, file.id), expected);
    }
  } finally { await s.close(); }
});


test('暂停的 BA 队列在新输入入队后恢复；内部任务回执不会自动恢复暂停', async () => {
  const s = await setup();
  try {
    const main = s.store.main('alice'); let resumed = 0;
    const state = { messages: [], askAnswers: {}, queue: { paused: true, items: [] as { status: string; content: string }[] } };
    const session = { getState: () => state, prepareSend: (content: string, options: object) => ({ sessionId: "main", requestId: crypto.randomUUID(), content, options }), sendPrepared: async (request: any) => { state.queue.items.push({ status: 'pending', content: request.content }); return { status: "accepted", requestId: request.requestId, queueStatus: "pending" }; }, resumeQueue: async () => { resumed++; state.queue.paused = false; return { ok: true }; } };
    s.engine.blade.connect = (async () => session) as any;
    s.engine.blade.ensureConfiguration = async () => true;
    s.store.command('alice', main.id, 'user', { content: '继续新任务' });
    await (s.engine as any).process(main);
    assert.equal(resumed, 1);
    state.queue.paused = true;
    s.store.command('alice', main.id, 'result', { content: '内部回执' });
    await (s.engine as any).process(main);
    assert.equal(resumed, 1);
  } finally { await s.close(); }
});

test('任务进度只返回当前用户的工具描述，并处理调用更新与不完整参数', async () => {
  const s = await setup();
  try {
    const task = s.engine.delegation.delegate('alice', { title: '制作', instruction: '制作 HTML' });
    const worker = s.store.get<{ id: string }>('SELECT id FROM conversations WHERE task_id=?', task.id)!;
    const other = s.engine.delegation.delegate('bob', { title: '私密任务', instruction: '不可跨用户查看' });
    s.store.debug('alice', worker.id, 'assistant', { content: '内部内容', tools: [
      { id: 'one', arguments: '{"description":"核实近期动态","command":"secret"}', status: 'running', result: '私密结果' },
      { id: 'partial', arguments: '{"description":', status: 'running' },
      { id: 'hidden', arguments: { command: 'internal' }, status: 'done' },
    ] });
    s.store.debug('alice', worker.id, 'assistant', { tools: [
      { id: 'one', arguments: { description: '核实近期动态' }, status: 'error' },
      { id: 'two', arguments: { description: '制作幻灯片' }, status: 'running' },
    ] });
    const steps = await s.client.taskProgress.query({ taskId: task.id });
    assert.deepEqual(steps.map(({ createdAt, ...step }) => step), [
      { id: 'one', description: '核实近期动态', completed: true },
      { id: 'two', description: '制作幻灯片', completed: false },
    ]);
    assert.equal(JSON.stringify(steps).includes('secret'), false);
    await assert.rejects(s.client.taskProgress.query({ taskId: other.id }), /NOT_FOUND/);
  } finally { await s.close(); }
});


test('批量发布按正文、附件、补充说明排序；重试不重复，失败不发布部分消息', async () => {
  const s = await setup();
  try {
    const main = s.store.main('alice');
    const call = { name: 'send_user_message', arguments: { requestId: 'batch-publish-0001', messages: [
      { content: '已完成，请查看文件。' },
      { attachments: [{ name: '结果.md', content: '# 结果', mime: 'text/markdown' }] },
      { content: '补充：数据截至今天。' },
    ] } };
    const first = await s.mcp(main.id, 'tools/call', call);
    const second = await s.mcp(main.id, 'tools/call', call);
    assert.equal(first.result.isError, undefined);
    assert.deepEqual(first.result.structuredContent, second.result.structuredContent);
    const messages = s.store.messages('alice');
    assert.deepEqual(messages.map(m => m.content), ['已完成，请查看文件。', '', '补充：数据截至今天。']);
    assert.deepEqual(messages.map(m => m.attachments.length), [0, 1, 0]);
    assert.deepEqual(first.result.structuredContent.messageIds, messages.map(m => m.id));
    const failed = await s.mcp(main.id, 'tools/call', { name: 'send_user_message', arguments: { requestId: 'batch-publish-0002', messages: [{ content: '不应发布' }, { attachments: [{ name: '不存在', fileId: crypto.randomUUID() }] }] } });
    assert.equal(failed.result.isError, true);
    assert.equal(s.store.messages('alice').length, 3);
  } finally { await s.close(); }
});

test('长任务无需指令消息窗口，按本轮 BA 提交结果收尾，续派不能复用旧终态', async () => {
  const s = await setup();
  try {
    const task = s.engine.delegation.delegate('alice', { title: '幻灯片', instruction: '做亮色版' });
    const conversation = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    s.store.run("UPDATE commands SET status='sent' WHERE conversation_id=?", conversation.id);
    s.store.run("UPDATE tasks SET status='succeeded',reported_generation=1 WHERE id=?", task.id);
    s.engine.delegation.append('alice', task.id, '改成黑色背景');
    const command = s.store.get<any>("SELECT * FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1", conversation.id)!;
    const requestId = crypto.randomUUID();
    s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify({ content: '改成黑色背景', prepared: { requestId } }), command.id);
    s.store.setTask('alice', task.id, 'running');
    const state = { status: 'completed', isStreaming: false, errorMessage: null, queue: { items: [] as any[] },
      messages: Array.from({ length: 40 }, () => ({ role: 'assistant', content: '与最终提交不同的普通输出' })),
      lastRun: { runId: 'old-run', status: 'completed', result: { result: '亮色版已完成', err_msg: '' } } };
    const delivery = { status: 'accepted', executionId: 'new-run', queueStatus: 'consumed' };
    const session = { getState: () => state, getDelivery: async (id: string) => { assert.equal(id, requestId); return delivery; }, dispose: () => {} };
    const reconcile = () => (s.engine as any).reconcile(conversation, session);
    await reconcile();
    assert.equal(s.store.task('alice', task.id)!.status, 'running');
    state.lastRun = { runId: 'new-run', status: 'completed', result: { result: '黑色版已完成并验证', err_msg: '' } };
    for (const queueStatus of ['pending', 'claimed', 'delivering']) {
      delivery.queueStatus = queueStatus; await reconcile();
      assert.equal(s.store.task('alice', task.id)!.status, 'running');
    }
    delivery.queueStatus = 'consumed';
    for (const commandStatus of ['pending', 'uncertain']) {
      s.store.run('UPDATE commands SET status=? WHERE id=?', commandStatus, command.id);
      await reconcile(); assert.equal(s.store.task('alice', task.id)!.status, 'running');
    }
    s.store.run("UPDATE commands SET status='sent' WHERE id=?", command.id);
    for (const queueStatus of ['pending', 'claimed', 'delivering']) {
      state.queue.items = [{ status: queueStatus }]; await reconcile();
      assert.equal(s.store.task('alice', task.id)!.status, 'running');
    }
    state.queue.items = []; state.isStreaming = true;
    await reconcile(); assert.equal(s.store.task('alice', task.id)!.status, 'running');
    state.isStreaming = false;
    let wakes = 0; s.engine.wake = () => { wakes++; };
    s.engine.blade.connect = (async () => session) as any;
    s.engine.blade.ensureConfiguration = async () => true;
    // Startup recovery and ordinary observation both use process, with no instruction in messages.
    await (s.engine as any).process(conversation);
    assert.equal(s.store.task('alice', task.id)!.status, 'succeeded');
    assert.equal(wakes, 1);
    const receipt = JSON.parse(s.store.get<any>("SELECT payload FROM commands WHERE kind='result'")!.payload);
    assert.equal(receipt.contextAttachments[0].data.status, 'succeeded');
    assert.match(receipt.contextAttachments[0].content, /黑色版已完成并验证/);
    assert.doesNotMatch(receipt.contextAttachments[0].content, /普通输出|亮色版/);
    await reconcile();
    assert.equal(s.store.get<any>("SELECT count(*) n FROM commands WHERE kind='result'")!.n, 1);
    const restarted = new Engine(s.store, s.engine.config); restarted.wake = () => {};
    try { await (restarted as any).reconcile(conversation, session); }
    finally { restarted.close(); }
    assert.equal(s.store.get<any>("SELECT count(*) n FROM commands WHERE kind='result'")!.n, 1);
  } finally { await s.close(); }
});

test('未提交和缺少信息的结果交回 main；查询回执期间停止、追加和重置不接受旧结果', async () => {
  const s = await setup();
  try {
    for (const scenario of ['missing', 'needs-info', 'failed', 'stopping', 'stopped', 'append', 'reset']) {
      const task = s.engine.delegation.delegate('alice', { title: scenario, instruction: '执行' });
      const conversation = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
      s.store.run("UPDATE commands SET status='sent',payload=? WHERE conversation_id=?", JSON.stringify({ prepared: { requestId: scenario } }), conversation.id);
      s.store.setTask('alice', task.id, 'running');
      const state = { status: scenario === 'failed' ? 'failed' : 'completed', isStreaming: false, errorMessage: '执行连接失败',
        queue: { items: [] }, messages: [], lastRun: { runId: scenario, status: scenario === 'failed' ? 'failed' : 'completed',
          result: scenario === 'missing' ? undefined : { result: '', err_msg: scenario === 'needs-info' ? '需要 main 确认时间范围' : '' } } };
      const session = { getState: () => state, dispose: () => {}, getDelivery: async () => {
        if (scenario === 'stopping' || scenario === 'stopped') s.store.setTask('alice', task.id, scenario);
        if (scenario === 'append') s.engine.delegation.append('alice', task.id, '新指令');
        if (scenario === 'reset') await s.store.reset('alice');
        return { status: 'accepted', queueStatus: 'consumed', executionId: scenario };
      } };
      const before = s.store.get<any>("SELECT count(*) n FROM commands WHERE kind='result'")!.n;
      await (s.engine as any).reconcile(conversation, session);
      if (['missing', 'needs-info', 'failed'].includes(scenario)) {
        assert.equal(s.store.task('alice', task.id)!.status, 'failed');
        const receipt = s.store.get<any>("SELECT payload FROM commands WHERE kind='result' ORDER BY rowid DESC LIMIT 1")!;
        assert.match(receipt.payload, scenario === 'missing' ? /未通过 submit_result/ : scenario === 'needs-info' ? /确认时间范围/ : /执行连接失败/);
      } else if (scenario !== 'reset') {
        assert.equal(s.store.get<any>("SELECT count(*) n FROM commands WHERE kind='result'")!.n, before);
      } else assert.equal(s.store.get<any>("SELECT count(*) n FROM commands WHERE kind='result'")!.n, 0);
    }
  } finally { await s.close(); }
});

test('IM 消息列表兼容字符串和直接文件对象，重试保持原顺序且不重复交付', async () => {
  const s = await setup();
  try {
    const main = s.store.main('alice');
    const task = s.engine.delegation.delegate('alice', { title: '月报', instruction: '制作 HTML' });
    const worker = s.store.get<{ id: string }>('SELECT id FROM conversations WHERE task_id=?', task.id)!;
    const call = { name: 'send_user_message', arguments: { requestId: 'im-delivery-001', messages: ['做好了，见附件。', { name: '月报.html', content: '<html>report</html>' }, { content: '可离线打开。' }] } };
    const first = await s.mcp(worker.id, 'tools/call', call);
    assert.equal(first.result.isError, undefined);
    const again = await s.mcp(worker.id, 'tools/call', call);
    assert.deepEqual(again.result, first.result);
    const messages = s.store.messages('alice');
    assert.deepEqual(messages.map(m => m.content), ['做好了，见附件。', '', '可离线打开。']);
    assert.equal((await s.store.fileBytes(messages[1].attachments[0].id)).toString(), '<html>report</html>');
    assert.equal(s.store.messages('bob').length, 0);
    assert.equal(s.store.main('alice').id, main.id);
  } finally { await s.close(); }
});

test('启动清理废弃工作空间关联后可重置，保留现用分组和其他用户记录', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'personal-agent-retired-bindings-'));
  let store = new Store(directory, { baUrl: TEST_BA_URL });
  try {
    for (const owner of ['alice', 'bob']) {
      store.saveUser({ id: owner, name: owner, avatar: null }, 'test-token');
      store.run('INSERT INTO workspace_groups VALUES(?,?)', owner, `${owner}-group`);
    }
    const old = store.main('alice'); const bob = store.main('bob');
    const file = await store.saveFile('bob', '保留.txt', 'text/plain', Buffer.from('keep'), store.main('bob').id);
    store.db.exec('CREATE TABLE workspace_bindings(conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),group_id TEXT NOT NULL,legacy_path TEXT)');
    store.run('INSERT INTO workspace_bindings VALUES(?,?,?)', old.id, 'old-group', '/old/path');
    await assert.rejects(store.reset('alice'), /FOREIGN KEY constraint failed/);
    store.close(); store = new Store(directory, { baUrl: TEST_BA_URL });
    assert.equal(store.get("SELECT name FROM sqlite_master WHERE name='workspace_bindings'"), undefined);
    assert.notEqual((await store.reset('alice')).id, old.id);
    assert.equal(store.main('bob').id, bob.id);
    assert.equal((await store.fileBytes(file.id)).toString(), 'keep');
    assert.equal(store.get<{ group_id: string }>('SELECT group_id FROM workspace_groups WHERE owner=?', 'alice')!.group_id, 'alice-group');
    assert.deepEqual(store.all('PRAGMA foreign_key_check'), []);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('附件文件清理失败仍停止旧会话并发布已清空事件，在新会话记录清理错误', async () => {
  const s = await setup();
  try {
    const old = s.store.main('alice');
    const file = await s.store.saveFile('alice', '旧附件.txt', 'text/plain', Buffer.from('old'), s.store.main('alice').id);
    const path = join(s.store.filesDir, file.id); rmSync(path); mkdirSync(path);
    const retired: string[] = [];
    s.engine.blade.retire = async c => { retired.push(c.id); };
    s.engine.blade.connect = async () => ({} as AgentSession);
    await s.client.reset.mutate({ conversationId: old.id });
    const fresh = s.store.main('alice');
    assert.notEqual(fresh.id, old.id); assert.deepEqual(retired, [old.id]);
    assert.equal(s.store.file('alice', file.id), undefined);
    assert.match(JSON.stringify(s.store.debugEntries('alice', fresh.id)), /旧附件文件清理失败/);
    assert.equal(s.store.get<{ kind: string }>('SELECT kind FROM events WHERE owner=? ORDER BY sequence DESC LIMIT 1', 'alice')!.kind, 'reset');
  } finally { await s.close(); }
});

test('重置事务失败保留记录和旧能力，不发布重置事件并解除锁', async () => {
  const s = await setup();
  try {
    const old = s.store.main('alice');
    s.store.insertMessage('alice', 'assistant', '保留消息', []);
    s.store.db.exec("CREATE TRIGGER reject_reset BEFORE DELETE ON conversations BEGIN SELECT RAISE(ABORT, '模拟重置失败'); END");
    const cursor = s.store.cursor('alice');
    await assert.rejects(s.client.reset.mutate({ conversationId: old.id }), /模拟重置失败/);
    assert.equal(s.engine.isResetting('alice'), false);
    assert.equal(s.store.main('alice').id, old.id);
    assert.equal(s.store.capability(s.store.decrypt(old.capability))!.id, old.id);
    assert.equal(s.store.messages('alice')[0].content, '保留消息');
    assert.deepEqual(s.store.all<{ kind: string }>('SELECT kind FROM events WHERE owner=? AND sequence>?', 'alice', cursor).map(e => e.kind), ['state']);
  } finally { await s.close(); }
});

test('重置仅清空当前用户、撤销旧能力并用当前方案立即创建新 BA 主会话，旧确认不能重复重置', async () => {
  const s = await setup();
  try {
    const old = s.store.main('alice');
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'old-main', old.id);
    s.store.run('INSERT INTO workspace_groups VALUES(?,?)', 'alice', 'alice-group');
    const task = s.engine.delegation.delegate('alice', { title: '旧任务', instruction: '执行' });
    s.store.run('UPDATE conversations SET ba_id=? WHERE task_id=?', 'old-worker', task.id);
    const file = await s.store.saveFile('alice', '旧附件.txt', 'text/plain', Buffer.from('old'), s.store.main('alice').id);
    s.store.insertMessage('alice', 'user', '旧消息', [file]);
    s.store.debug('alice', old.id, 'assistant', { content: '旧记录' });
    const bob = s.store.main('bob');
    const bobFile = await s.store.saveFile('bob', '保留.txt', 'text/plain', Buffer.from('keep'), s.store.main('bob').id);
    s.store.insertMessage('bob', 'assistant', '保留消息', [bobFile]);
    const calls: string[] = []; let created: any; let asset: any;
    s.engine.blade.client = (() => ({
      json: async (method: string, path: string, body: any) => { calls.push(`${method} ${path}`); if (path === '/api/session-assets/solutions') { asset = body; return { asset_id: 'new-asset' }; } return {}; },
      chatGroups: { list: async () => [], create: async () => ({ id: 'alice-group' }) },
      sessions: { createSessionWithRequest: async (body: any) => { created = body; return { session_id: 'new-main' }; } },
      hub: { connect: async (baId: string) => ({
        getState: () => ({ queue: { items: baId === 'new-main' ? [] : [{ id: 'pending', version: 1, status: 'pending' }] } }),
        cancelQueuedMessage: async () => { calls.push(`cancel ${baId}`); return { ok: true }; },
        subscribe: () => {}, on: () => {}, dispose: () => {},
      }) },
    })) as any;
    assert.deepEqual(await s.client.reset.mutate({ conversationId: old.id }), { ok: true });
    const fresh = s.store.main('alice');
    assert.notEqual(fresh.id, old.id); assert.equal(fresh.ba_id, 'new-main');
    assert.equal(s.store.get<{ group_id: string }>('SELECT group_id FROM workspace_groups WHERE owner=?', 'alice')!.group_id, 'alice-group');
    assert.equal(created.chat_group_id, 'alice-group');
    assert.equal(created.biz_role_id, 'main'); assert.deepEqual(created.mcp_sources[0].include_tools, [...MAIN_TOOLS]);
    assert.ok(asset.files.some((f: any) => f.path === 'roles/main/AGENTS.md.j2' && f.content.includes('用户消息的唯一出口')));
    for (const oldId of ['old-main', 'old-worker']) { assert.ok(calls.includes(`cancel ${oldId}`)); assert.ok(calls.includes(`POST /api/sessions/${oldId}/stop`)); }
    assert.equal(s.store.capability(s.store.decrypt(old.capability)), undefined);
    assert.deepEqual(s.store.messages('alice'), []); assert.deepEqual(s.store.tasks('alice'), []);
    assert.equal(s.store.file('alice', file.id), undefined); await assert.rejects(s.store.fileBytes(file.id));
    assert.deepEqual(s.store.debugEntries('alice', old.id), []);
    assert.equal(s.store.get<any>('SELECT count(*) n FROM commands WHERE owner=?', 'alice')!.n, 0);
    assert.equal(s.store.authenticate(s.cookie), 'alice');
    assert.equal(s.store.main('bob').id, bob.id); assert.equal(s.store.messages('bob')[0].content, '保留消息');
    assert.equal((await s.store.fileBytes(bobFile.id)).toString(), 'keep');
    await assert.rejects(s.client.reset.mutate({ conversationId: old.id }), /助手已重置/);
    assert.equal(s.store.main('alice').id, fresh.id);
  } finally { await s.close(); }
});

test('重置期间的在途 MCP 文件发布不能恢复旧消息或附件，旧任务终态不能回流', async () => {
  const s = await setup();
  try {
    const old = s.store.main('alice');
    const task = s.engine.delegation.delegate('alice', { title: '旧任务', instruction: '执行' });
    const worker = s.store.get<any>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    let started!: () => void; let finish!: (value: Buffer<ArrayBuffer>) => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    s.engine.blade.file = async () => { started(); return new Promise<Buffer<ArrayBuffer>>(resolve => { finish = resolve; }); };
    s.engine.blade.retire = async () => {};
    s.engine.blade.connect = (async (id: string) => { s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'fresh-ba', id); return {}; }) as any;
    const publish = s.mcp(worker.id, 'tools/call', { name: 'send_user_message', arguments: { requestId: 'reset-inflight-001', attachments: [{ name: '旧结果.md', path: 'result.md' }] } });
    await reading;
    await s.client.reset.mutate({ conversationId: old.id });
    finish(Buffer.from('迟到的旧结果'));
    const result = await publish;
    assert.equal(result.result.isError, true); assert.match(result.result.content[0].text, /助手已重置/);
    await (s.engine as any).reconcile(worker, { getState: () => ({ status: 'completed' }) });
    assert.deepEqual(s.store.messages('alice'), []);
    assert.equal(s.store.get<any>('SELECT count(*) n FROM files WHERE owner=?', 'alice')!.n, 0);
    assert.equal(s.store.get<any>('SELECT count(*) n FROM commands WHERE owner=?', 'alice')!.n, 0);
  } finally { await s.close(); }
});

test('重置后 BA 创建失败明确记录清空结果，解除重置锁后新输入仍进入新主会话', async () => {
  const s = await setup();
  try {
    const old = s.store.main('alice'); s.store.insertMessage('alice', 'assistant', '旧消息', []);
    s.engine.blade.retire = async () => {};
    s.engine.blade.connect = async () => { throw new Error('BA 不可用'); };
    await assert.rejects(s.client.reset.mutate({ conversationId: old.id }), /记录已清空，新会话创建失败/);
    assert.equal(s.engine.isResetting('alice'), false);
    assert.deepEqual(s.store.messages('alice'), []);
    const fresh = s.store.main('alice'); assert.notEqual(fresh.id, old.id);
    assert.match(fresh.error!, /BA 不可用/);
    assert.equal(s.store.get<{ kind: string }>('SELECT kind FROM events WHERE owner=? ORDER BY sequence DESC LIMIT 1', 'alice')!.kind, 'reset');
    await s.client.send.mutate({ requestId: crypto.randomUUID(), content: '重试', attachments: [] });
    assert.equal(s.store.get<any>('SELECT conversation_id FROM commands WHERE owner=?', 'alice')!.conversation_id, fresh.id);
  } finally { await s.close(); }
});


test('RPC 取消文件读取后不发布消息，同一业务请求可明确重试', async () => {
  const s = await setup();
  let resume!: () => void; let entered!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const reading = new Promise<void>(resolve => { entered = resolve; });
  s.engine.blade.file = async () => { entered(); await gate; return Buffer.from('result'); };
  try {
    const main = s.store.main('alice');
    const input = { name: 'send_user_message', arguments: { requestId: 'cancel-publish-001', attachments: [{ name: '结果.md', path: 'result.md' }] } };
    const controller = new AbortController();
    const pending = s.mcp(main.id, 'tools/call', input, controller.signal);
    await reading; controller.abort(); resume();
    assert.equal((await pending).result.isError, true);
    assert.equal(s.store.messages('alice').length, 0);
    assert.equal(s.store.all('SELECT * FROM tool_receipts').length, 0);
    assert.equal((await s.mcp(main.id, 'tools/call', input)).result.isError, undefined);
    assert.equal(s.store.messages('alice').length, 1);
  } finally { resume(); await s.close(); }
});


test('终态 worker 释放连接，追加时重建来源且保留主助手连接', async () => {
  const s = await setup();
  const providers: { closed: boolean; ready: () => Promise<void>; dispose: () => void }[] = [];
  s.engine.blade.client = () => ({ connectToolProvider: () => {
    const provider = { closed: false, ready: async () => {}, dispose() { this.closed = true; } };
    providers.push(provider); return provider;
  } }) as unknown as BladeClient;
  const ensureProvider = BladeRuntime.prototype.ensureProvider.bind(s.engine.blade);
  const reconcile = (s.engine as unknown as { reconcile: (c: ConversationRow, session: AgentSession) => Promise<void> }).reconcile.bind(s.engine);
  try {
    await ensureProvider(s.store.main('alice'));
    const task = s.engine.delegation.delegate('alice', { title: '任务', instruction: '执行' });
    const id = s.store.get<{ id: string }>('SELECT id FROM conversations WHERE task_id=?', task.id)!.id;
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'worker-ba', id);
    const conversation = s.store.conversation(id)!;
    await ensureProvider(conversation);
    const complete = async () => {
      const command = s.store.get<{ id: string }>('SELECT id FROM commands WHERE conversation_id=? AND kind=? ORDER BY rowid DESC LIMIT 1', id, 'instruction')!;
      s.store.run('UPDATE commands SET payload=? WHERE id=?', JSON.stringify({ content: '执行', prepared: { requestId: 'worker-request' } }), command.id);
      s.store.run("UPDATE commands SET status='sent' WHERE conversation_id=?", id);
      s.store.setTask('alice', task.id, 'running');
      await reconcile(conversation, { dispose: () => {}, getDelivery: async () => ({ status: 'accepted', queueStatus: 'consumed', executionId: 'worker-run' }), getState: () => ({ status: 'completed', isStreaming: false, queue: { items: [] }, lastRun: { runId: 'worker-run', status: 'completed', result: { result: '完成', err_msg: '' } }, messages: [
        { role: 'user', content: '执行', client_request_id: 'worker-request' }, { role: 'assistant', content: '完成' },
      ] }) } as unknown as AgentSession);
    };
    await complete();
    assert.equal(s.store.task('alice', task.id)!.status, 'succeeded');
    assert.equal(providers[0].closed, false); assert.equal(providers[1].closed, true);
    s.engine.delegation.append('alice', task.id, '继续执行');
    await ensureProvider(s.store.conversation(id)!);
    assert.equal(providers.length, 3); assert.equal(providers[2].closed, false);
    assert.equal(s.store.conversation(id)!.ba_id, 'worker-ba');
    await complete(); assert.equal(providers[2].closed, true);
    assert.equal(providers[0].closed, false);
  } finally { await s.close(); }
});


test('取消 RPC 能终止已经开始读取的真实附件响应流', { timeout: 5000 }, async t => {
  const s = await setup();
  let response: ServerResponse | undefined;
  let reading!: () => void;
  const started = new Promise<void>(resolve => { reading = resolve; });
  const server = createServer((_request, reply) => {
    response = reply; reply.writeHead(200); reply.write('first chunk');
  });
  t.after(async () => {
    response?.destroy(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve())); await s.close();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const client = new BladeClient({ baseUrl: `http://127.0.0.1:${address.port}`, tokenStorage: 'memory',
    fetchImpl: async (url, options) => {
      const result = await fetch(url, options);
      const stream = result.body!.pipeThrough(new TransformStream({ transform(chunk, controller) { controller.enqueue(chunk); reading(); } }));
      return new Response(stream, { status: result.status });
    },
  });
  s.engine.blade.client = () => client;
  const main = s.store.main('alice'); s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'main-ba', main.id);
  const controller = new AbortController();
  const download = s.engine.blade.file(s.store.conversation(main.id)!, 'result.md', controller.signal);
  await started; controller.abort();
  await assert.rejects(download, { name: 'AbortError' });
});
test('SDK 请求在网络发送前持久化；回执丢失后复用快照，不再添加 delivery 标记', async () => {
  const s = await setup();
  try {
    const main = s.store.main('alice');
    const attachments = [{ id: 'receipt', label: '报告', content: '当时的完整结果', data: { status: 'succeeded' } }];
    const commandId = s.store.command('alice', main.id, 'result', { content: '任务已完成', contextAttachments: attachments });
    let prepareCount = 0; let sent = 0; const requests: any[] = [];
    const session = {
      getState: () => ({ messages: [], askAnswers: {}, queue: { paused: false, items: [] } }),
      prepareSend: (content: string, options: object) => { prepareCount++; return { sessionId: 'ba-main', requestId: crypto.randomUUID(), content, options }; },
      sendPrepared: async (request: any) => {
        const saved = JSON.parse(s.store.get<any>('SELECT payload FROM commands WHERE id=?', commandId)!.payload);
        assert.deepEqual(saved.prepared, request);
        assert.equal(request.content, '任务已完成');
        assert.deepEqual(request.options.contextAttachments, attachments);
        assert.equal(request.options.queueWhenRunning, false);
        assert.equal(request.content.includes('[delivery:'), false);
        requests.push(request); sent++;
        return { status: sent === 1 ? 'unknown' : 'accepted', requestId: request.requestId };
      },
    };
    s.engine.blade.connect = (async () => session) as any;
    s.engine.blade.ensureConfiguration = async () => true;
    await assert.rejects(() => (s.engine as any).process(main), /待确认/);
    const restarted = new Engine(s.store, testConfig({ publicUrl: "http://localhost:5173", dataDir: s.store.directory })); restarted.wake = () => {};
    restarted.blade.connect = (async () => session) as any;
    restarted.blade.ensureProvider = async () => {};
    restarted.blade.ensureConfiguration = async () => true;
    await (restarted as any).process(main);
    assert.equal(prepareCount, 1);
    assert.deepEqual(requests[0], requests[1]);
    assert.equal(s.store.get<any>('SELECT status FROM commands WHERE id=?', commandId)!.status, 'sent');
    restarted.close();
  } finally { await s.close(); }
});


test('BA 已接收的消息在恢复队列失败与重连后保持 sent，不重复发送', async () => {
  const s = await setup();
  try {
    const main = s.store.main('alice');
    let sends = 0;
    const session = {
      prepareSend: (content: string, options: object) => ({ sessionId: 'main', requestId: 'same-request', content, options }),
      sendPrepared: async (request: any) => { sends++; return { status: 'accepted', requestId: request.requestId, queueStatus: 'pending' }; },
      getState: () => ({ messages: [], askAnswers: {}, queue: { paused: true, pauseReason: 'run_failed', items: [{ status: 'pending' }] } }),
      resumeQueue: async () => ({ ok: false, message: '队列恢复失败' }),
    };
    s.engine.blade.connect = (async () => session) as any;
    s.engine.blade.ensureConfiguration = async () => true;
    const messageId = s.store.insertMessage('alice', 'user', '继续处理', []);
    const commandId = s.store.command('alice', main.id, 'user', { content: '继续处理', messageId });
    await assert.rejects((s.engine as any).process(main), /队列恢复失败/);
    assert.equal(s.store.get<any>('SELECT status FROM commands WHERE id=?', commandId)!.status, 'sent');
    assert.equal(s.store.message('alice', messageId)!.delivery, 'sent');
    assert.equal(JSON.parse(s.store.get<any>('SELECT payload FROM commands WHERE id=?', commandId)!.payload).prepared.requestId, 'same-request');
    const restarted = new Engine(s.store, testConfig({ publicUrl: 'http://localhost:5173', dataDir: s.store.directory }));
    restarted.wake = () => {};
    restarted.blade.connect = (async () => session) as any;
    restarted.blade.ensureConfiguration = async () => true;
    try { await (restarted as any).process(main); } finally { restarted.close(); }
    assert.equal(sends, 1);
  } finally { await s.close(); }
});

test('超限内部回执明确失败并保留完整快照，不无限重试或新增用户消息', async () => {
  const s = await setup();
  try {
    const { AgentSession } = await import('@blade-hq/agent-client');
    const main = s.store.main('alice');
    const bodies = [
      [{ id: 'long', label: '报告', content: '汉'.repeat(64001) }],
      [{ id: 'large', label: '报告', content: '摘要', data: { result: '汉'.repeat(100000) } }],
    ];
    const commands = bodies.map(contextAttachments => s.store.command('alice', main.id, 'result', { content: '任务已完成', contextAttachments }));
    const snapshots = commands.map(id => s.store.get<any>('SELECT payload FROM commands WHERE id=?', id)!.payload);
    let prepares = 0; let sends = 0;
    const session = {
      getState: () => ({ messages: [], askAnswers: {}, queue: { paused: false, items: [] } }),
      prepareSend: (content: string, options: any) => {
        prepares++;
        return AgentSession.prototype.prepareSend.call({ sessionId: 'ba-main' } as any, content, options);
      },
      sendPrepared: async () => { sends++; return { status: 'accepted' }; },
    };
    s.engine.blade.connect = (async () => session) as any;
    s.engine.blade.ensureConfiguration = async () => true;
    const messageCount = s.store.messages('alice').length;
    await (s.engine as any).process(main);
    await (s.engine as any).process(main);
    assert.equal(prepares, 2); assert.equal(sends, 0);
    commands.forEach((id, index) => {
      const row = s.store.get<any>('SELECT * FROM commands WHERE id=?', id)!;
      assert.equal(row.status, 'failed'); assert.match(row.error, /内部回执未发送/);
      assert.equal(row.payload, snapshots[index]);
    });
    assert.equal(s.store.messages('alice').length, messageCount);
    assert.equal(s.store.all("SELECT * FROM debug WHERE conversation_id=? AND kind='error'", main.id).length, 2);
  } finally { await s.close(); }
});


for (const stage of ['body', 'write'] as const) test(`浏览器附件上传在 ${stage} 阶段跨越重置时拒绝旧文件，重试可正常上传`, async t => {
  const s = await setup();
  let entered!: () => void; let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const old = s.store.main('alice');
  s.engine.blade.connect = async () => ({} as AgentSession);
  if (stage === 'body') {
    const main = s.store.main.bind(s.store);
    t.mock.method(s.store, 'main', (owner: string) => { const value = main(owner); entered(); return value; });
  } else {
    const save = s.store.saveFile.bind(s.store);
    t.mock.method(s.store, 'saveFile', async (...args: Parameters<Store['saveFile']>) => { entered(); await gate; return save(...args); });
  }
  const boundary = 'pa-reset-upload';
  const upload = httpRequest(`${s.address}/api/files`, { method: 'POST', headers: {
    Cookie: `pa_session=${s.cookie}`, Origin: 'http://localhost:5173', 'Content-Type': `multipart/form-data; boundary=${boundary}`,
  } });
  const response = new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    upload.on('error', reject);
    upload.on('response', reply => { let body = ''; reply.setEncoding('utf8'); reply.on('data', part => { body += part; }); reply.on('end', () => resolve({ status: reply.statusCode, body })); reply.on('error', reject); });
  });
  upload.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="old.txt"\r\nContent-Type: text/plain\r\n\r\n`);
  const end = () => upload.end(`old bytes\r\n--${boundary}--\r\n`);
  if (stage === 'write') end();
  try {
    await started;
    await s.client.reset.mutate({ conversationId: old.id });
    if (stage === 'body') end(); else release();
    const result = await response;
    assert.equal(result.status, 409); assert.match(result.body, /助手已重置/);
    assert.notEqual(s.store.main('alice').id, old.id);
    assert.deepEqual(s.store.all('SELECT * FROM files WHERE owner=?', 'alice'), []);
    assert.deepEqual(await readdir(s.store.filesDir), []);
    const retry = new FormData(); retry.set('file', new Blob(['new bytes']), 'new.txt');
    const retried = await fetch(`${s.address}/api/files`, { method: 'POST', headers: { Cookie: `pa_session=${s.cookie}`, Origin: 'http://localhost:5173' }, body: retry });
    assert.equal(retried.status, 200);
    const file = await retried.json() as { id: string };
    assert.equal((await s.store.fileBytes(file.id)).toString(), 'new bytes');
  } finally { release(); upload.destroy(); await s.close(); }
});

test('连接器列表使用当前用户的 BA 身份，只返回展示信息；未登录不能读取', async () => {
  const s = await setup();
  try {
    const owners: string[] = [];
    s.engine.blade.client = ((owner: string) => ({ json: async (method: string, path: string) => {
      owners.push(owner); assert.equal(method, 'GET'); assert.equal(path, '/api/connectors');
      return { connectors: [{ name: `connector.personal.${owner}`, display_name: owner, available: false, description: '测试连接器', source: 'personal', operations: 2, connection: { status: 'connected', account_label: owner, verified_at: '', state: { token: 'must-stay-in-ba' } }, authorization: { secret: 'must-stay-in-ba' }, config: { token: 'must-stay-in-ba' } }] };
    } })) as unknown as typeof s.engine.blade.client;
    const response = await s.client.connectors.query();
    assert.deepEqual(owners, ['alice']);
    assert.equal(response.connectors[0].connection.account_label, 'alice');
    assert.equal(response.connectors[0].available, false);
    assert.equal(JSON.stringify(response).includes('must-stay-in-ba'), false);
    assert.equal('manageUrl' in response, false);
    const bob = createTRPCClient<AppRouter>({ links: [httpBatchLink({ url: `${s.address}/api/trpc`, headers: { Cookie: `pa_session=${s.store.login('bob')}` } })] });
    assert.equal((await bob.connectors.query()).connectors[0].name, 'connector.personal.bob');
    const anonymous = createTRPCClient<AppRouter>({ links: [httpBatchLink({ url: `${s.address}/api/trpc` })] });
    await assert.rejects(anonymous.connectors.query(), /请先登录/);
    assert.deepEqual(owners, ['alice', 'bob']);
  } finally { await s.close(); }
});

test('连接器上游失败或契约不兼容时返回可重试错误，不泄露上游内容', async () => {
  const s = await setup();
  try {
    s.engine.blade.client = (() => ({ json: async () => { throw new Error('remote-secret'); } })) as unknown as typeof s.engine.blade.client;
    await assert.rejects(s.client.connectors.query(), error => error instanceof Error && error.message.includes('暂时无法读取') && !error.message.includes('remote-secret'));
    s.engine.blade.client = (() => ({ json: async () => ({ unexpected: 'remote-secret' }) })) as unknown as typeof s.engine.blade.client;
    await assert.rejects(s.client.connectors.query(), /暂时无法读取/);
    s.engine.blade.client = (() => ({ json: async () => ({ connectors: [] }) })) as unknown as typeof s.engine.blade.client;
    assert.deepEqual((await s.client.connectors.query()).connectors, []);
  } finally { await s.close(); }
});

function connectionFixture(name = 'connector.personal.example', status = 'disconnected') {
  return { name, authorization: null as null | { type: 'browser'; url: string }, connection: { status, account_label: '', verified_at: '' }, config: { state: 'ready', schema: { type: 'object', properties: { host: { type: 'string' }, password: { type: 'string', writeOnly: true }, token: { type: 'string', writeOnly: true } } }, values: { host: 'https://example.test', password: 'never-return-password', token: 'never-return-token' }, write_only: ['/password'], revision: '4' } };
}

test('删除连接器要求先断开，使用当前用户 SDK；内置、匿名及其他用户的条目不能删除', async () => {
  const s = await setup();
  try {
    const name = 'connector.personal.example';
    const catalogs = new Map(['alice', 'bob'].map(owner => [owner, [{ name, source: 'personal', display_name: owner, operations: 1, connection: { status: 'connected' } }]]));
    const deleted: string[] = [];
    s.engine.blade.client = ((owner: string) => ({ connectors: {
      list: async () => ({ connectors: catalogs.get(owner)! }),
      delete: async (target: string) => { deleted.push(owner); catalogs.set(owner, catalogs.get(owner)!.filter(item => item.name !== target)); return { name: target }; },
    } })) as unknown as typeof s.engine.blade.client;
    await assert.rejects(s.client.deleteConnector.mutate({ name }), /先断开连接/);
    assert.deepEqual(deleted, []);
    catalogs.get('alice')![0].connection.status = 'disconnected';
    await assert.rejects(s.client.deleteConnector.mutate({ name: 'connector.builtin.erpnext' }), /内置连接器不能删除/);
    await assert.rejects(s.client.deleteConnector.mutate({ name: 'connector.personal.bob-only' }), /连接器不存在/);
    await assert.rejects(s.client.deleteConnector.mutate({ name: '../another-api' }));
    const anonymous = createTRPCClient<AppRouter>({ links: [httpBatchLink({ url: `${s.address}/api/trpc`, headers: { Origin: 'http://localhost:5173' } })] });
    await assert.rejects(anonymous.deleteConnector.mutate({ name }), /请先登录/);
    assert.deepEqual(deleted, []);
    assert.deepEqual(await s.client.deleteConnector.mutate({ name }), { deleted: true });
    assert.deepEqual(deleted, ['alice']);
    assert.equal(catalogs.get('alice')!.length, 0);
    assert.equal(catalogs.get('bob')!.length, 1);
    assert.equal(s.store.token('alice'), 'test-alice-secret');
  } finally { await s.close(); }
});

test('删除失败不报告成功或清理授权；上游错误内容不返回给用户', async () => {
  const s = await setup();
  try {
    const name = 'connector.personal.example';
    let status = 'auth_required';
    let source = 'personal';
    let deletes = 0;
    s.engine.blade.client = (() => ({ connectors: {
      list: async () => ({ connectors: [{ name, source, display_name: 'example', available: false, operations: 0, connection: { status } }] }),
      delete: async () => { deletes++; throw new Error('upstream-credential-must-not-leak'); },
    } })) as unknown as typeof s.engine.blade.client;
    await assert.rejects(s.client.deleteConnector.mutate({ name }), /先断开连接/);
    status = 'disconnected'; source = 'builtin';
    await assert.rejects(s.client.deleteConnector.mutate({ name }), /只能删除自己的个人连接器/);
    assert.equal(deletes, 0);
    source = 'personal';
    s.store.run('INSERT INTO connector_authorizations(id,owner,name,ba_id,expires) VALUES(?,?,?,?,?)', 'kept-auth', 'alice', name, 'kept-session', Date.now() + 60_000);
    await assert.rejects(s.client.deleteConnector.mutate({ name }), error => error instanceof Error && error.message.includes('删除结果尚未确认') && !error.message.includes('upstream-credential'));
    assert.equal(deletes, 1);
    assert.ok(s.store.get('SELECT id FROM connector_authorizations WHERE id=?', 'kept-auth'));
  } finally { await s.close(); }
});

test('删除不可用个人连接器后只回收该用户对应的授权浏览器', async () => {
  const s = await setup();
  try {
    const name = 'connector.personal.example';
    const removed: { owner: string; session: string }[] = [];
    for (const owner of ['alice', 'bob']) {
      s.store.run('INSERT INTO connector_browser_sessions(owner,name,ba_id) VALUES(?,?,?)', owner, name, `${owner}-managed`);
      s.store.run('INSERT INTO connector_authorizations(id,owner,name,ba_id,expires) VALUES(?,?,?,?,?)', `${owner}-auth`, owner, name, `${owner}-pending`, Date.now() + 60_000);
    }
    s.engine.blade.client = ((owner: string) => ({
      connectors: {
        list: async () => ({ connectors: [{ name, source: 'personal', display_name: 'example', available: false, operations: 0, connection: { status: 'disconnected' } }] }),
        delete: async () => ({ name }),
      },
      sessions: { deleteSession: async (session: string) => { removed.push({ owner, session }); } },
    })) as unknown as typeof s.engine.blade.client;
    assert.deepEqual(await s.client.deleteConnector.mutate({ name }), { deleted: true });
    await cleanupExpiredAuthorizations(s.engine);
    assert.equal(s.store.get('SELECT ba_id FROM connector_browser_sessions WHERE owner=? AND name=?', 'alice', name), undefined);
    assert.ok(s.store.get('SELECT ba_id FROM connector_browser_sessions WHERE owner=? AND name=?', 'bob', name));
    assert.ok(s.store.get('SELECT id FROM connector_authorizations WHERE id=?', 'bob-auth'));
    assert.ok(removed.some(item => item.session === 'alice-managed'));
    assert.ok(removed.some(item => item.session === 'alice-pending'));
    assert.ok(removed.every(item => item.owner === 'alice'));
  } finally { await s.close(); }
});

test('连接器详情剔除已保存秘密，连接与断开使用当前用户身份并转发修订号', async () => {
  const s = await setup();
  try {
    const calls: { owner: string; method: string; path: string; body: unknown }[] = [];
    let status = 'disconnected';
    s.engine.blade.client = ((owner: string) => ({ json: async (method: string, path: string, body: unknown) => {
      calls.push({ owner, method, path, body });
      if (method === 'PUT') status = 'connected';
      if (method === 'DELETE') status = 'disconnected';
      return connectionFixture('connector.personal.example', status);
    } })) as unknown as typeof s.engine.blade.client;
    const detail = await s.client.connector.query({ name: 'connector.personal.example' });
    assert.deepEqual(detail.config.values, { host: 'https://example.test' });
    assert.equal(JSON.stringify(detail).includes('never-return'), false);
    assert.deepEqual(await s.client.connectConnector.mutate({ name: 'connector.personal.example', expected_revision: '4', set: [{ path: '/password', value: 'new-fixture-secret' }], remove: [] }), { connected: true });
    assert.deepEqual(calls.find(c => c.method === 'PUT')?.body, { expected_revision: '4', set: [{ path: '/password', value: 'new-fixture-secret' }], remove: [] });
    assert.deepEqual(await s.client.disconnectConnector.mutate({ name: 'connector.personal.example' }), { disconnected: true });
    assert.equal(calls.every(c => c.owner === 'alice' && c.path === '/api/connectors/connector.personal.example/connection'), true);
    assert.equal(s.store.token('alice'), 'test-alice-secret');
    const anon = createTRPCClient<AppRouter>({ links: [httpBatchLink({ url: `${s.address}/api/trpc`, headers: { Origin: 'http://localhost:5173' } })] });
    await assert.rejects(anon.disconnectConnector.mutate({ name: 'connector.personal.example' }), /请先登录/);
    await assert.rejects(s.client.connector.query({ name: '../another-api' }));
    assert.equal(calls.length, 4);
  } finally { await s.close(); }
});

test('网页登录只返回受信任的 BA 入口，不允许用普通表单伪造网页登录会话', async () => {
  const s = await setup();
  try {
    const methods: string[] = [];
    s.engine.blade.client = (() => ({ json: async (method: string) => {
      methods.push(method); const view = connectionFixture();
      view.authorization = { type: 'browser', url: 'https://untrusted.example/never-forward' };
      return view;
    } })) as unknown as typeof s.engine.blade.client;
    const view = await s.client.connector.query({ name: 'connector.personal.example' });
    assert.equal(view.browserAuthorization, true);
    assert.equal('browserAuthUrl' in view, false);
    assert.equal(JSON.stringify(view).includes('untrusted.example'), false);
    await assert.rejects(s.client.connectConnector.mutate({ name: 'connector.personal.example', expected_revision: '4', set: [] }), /登录窗口/);
    assert.equal(methods.includes('PUT'), false);
  } finally { await s.close(); }
});

test('连接修订冲突、未确认连接和断开失败保留可重试错误且不泄露上游内容', async () => {
  const s = await setup();
  try {
    s.engine.blade.client = (() => ({ json: async (method: string) => {
      if (method === 'GET') return connectionFixture();
      throw Object.assign(new Error('upstream-secret'), { status: 409 });
    } })) as unknown as typeof s.engine.blade.client;
    await assert.rejects(s.client.connectConnector.mutate({ name: 'connector.personal.example', expected_revision: '3', set: [] }), error => error instanceof Error && error.message.includes('配置已更新') && !error.message.includes('upstream-secret'));
    await assert.rejects(s.client.disconnectConnector.mutate({ name: 'connector.personal.example' }), /断开结果尚未确认/);
    s.engine.blade.client = (() => ({ json: async () => connectionFixture() })) as unknown as typeof s.engine.blade.client;
    await assert.rejects(s.client.connectConnector.mutate({ name: 'connector.personal.example', expected_revision: '4', set: [] }), /连接未确认/);
  } finally { await s.close(); }
});

test('网页登录由 PA 服务端身份创建，会话凭据不交给前端；拒绝跨账号、错连接器、过期与重复提交', async () => {
  const s = await setup();
  try {
    const calls: { owner: string; method: string; body?: any }[] = [];
    s.engine.blade.client = ((owner: string) => ({
      sessions: { createSessionWithRequest: async () => ({ session_id: 'server-held-browser-session' }), deleteSession: async () => ({ deleted: true }) },
      connectors: { read: async () => { const view = connectionFixture(); view.authorization = { type: 'browser', url: 'https://login.example.test/' }; return view; }, startBrowserAuthorization: async () => {
        calls.push({ owner, method: 'start' });
        const view = connectionFixture(); view.authorization = { type: 'browser', url: 'https://login.example.test/' };
        return { session_id: 'server-held-browser-session', view };
      } },
      json: async (method: string, path: string, body?: unknown) => {
        calls.push({ owner, method, body });
        if (path.endsWith('/browser/tabs')) return { data: [{ id: 'login-tab', url: 'https://login.example.test/' }] };
        const view = connectionFixture('connector.personal.example', method === 'PUT' ? 'connected' : 'disconnected');
        view.authorization = { type: 'browser', url: 'https://login.example.test/' }; return view;
      },
    })) as unknown as typeof s.engine.blade.client;
    const start = await s.client.startConnectorAuthorization.mutate({ name: 'connector.personal.example' });
    assert.equal(calls[0].owner, 'alice');
    assert.equal(start.browser.conversationId, start.authorizationId);
    assert.equal(JSON.stringify(start).includes('server-held-browser-session'), false);
    assert.equal(JSON.stringify(start).includes('test-alice-secret'), false);
    assert.equal(JSON.stringify(start).includes('never-return-password'), false);
    const input = { name: 'connector.personal.example', authorizationId: start.authorizationId, expected_revision: '4', set: [] };
    const bob = createTRPCClient<AppRouter>({ links: [httpBatchLink({ url: `${s.address}/api/trpc`, headers: { Cookie: `pa_session=${s.store.login('bob')}`, Origin: 'http://localhost:5173' } })] });
    await assert.rejects(bob.connectConnector.mutate(input), /登录窗口/);
    await assert.rejects(s.client.connectConnector.mutate({ ...input, name: 'connector.personal.other' }), /登录窗口/);
    s.store.run('UPDATE connector_authorizations SET expires=0 WHERE id=?', start.authorizationId);
    await assert.rejects(s.client.connectConnector.mutate(input), /登录窗口/);
    s.store.run('UPDATE connector_authorizations SET expires=? WHERE id=?', Date.now() + 60_000, start.authorizationId);
    assert.equal(calls.filter(c => c.method === 'PUT').length, 0);
    assert.deepEqual(await s.client.connectConnector.mutate(input), { connected: true });
    assert.equal(calls.find(c => c.method === 'PUT')!.body.session_id, 'server-held-browser-session');
    await assert.rejects(s.client.connectConnector.mutate(input), /登录窗口/);
    await s.client.startConnectorAuthorization.mutate({ name: 'connector.personal.example' });
    await s.store.reset('alice');
    await cleanupExpiredAuthorizations(s.engine);
    assert.equal(s.store.get<any>('SELECT count(*) n FROM connector_authorizations')!.n, 0);
  } finally { await s.close(); }
});

test('取消与过期认证清理 BA 会话，失败保留重试；成功认证由连接器持有至断开时清理', async () => {
  const s = await setup();
  try {
    let sequence = 0; const deleted: string[] = []; let failDelete = false;
    s.engine.blade.client = (() => ({
      sessions: {
        createSessionWithRequest: async () => ({ session_id: `login-${++sequence}` }),
        deleteSession: async (id: string) => { if (failDelete) throw new Error('temporary remote-secret'); deleted.push(id); return { deleted: true }; },
      },
      connectors: {
        read: async () => ({ ...connectionFixture(), authorization: { type: 'browser', url: 'https://login.example.test/' } }),
        startBrowserAuthorization: async (_name: string, id: string) => ({ session_id: id, view: { ...connectionFixture(), authorization: { type: 'browser', url: 'https://login.example.test/' } } }),
      },
      json: async (method: string, path: string) => path.endsWith('/browser/tabs') ? { data: [{ id: 'tab', url: 'https://login.example.test/' }] } : ({ ...connectionFixture('connector.personal.example', method === 'PUT' ? 'connected' : 'disconnected'), authorization: { type: 'browser', url: 'https://login.example.test/' } }),
    })) as unknown as typeof s.engine.blade.client;
    const begin = () => s.client.startConnectorAuthorization.mutate({ name: 'connector.personal.example' });
    const first = await begin();
    failDelete = true;
    await assert.rejects(s.client.cancelConnectorAuthorization.mutate({ authorizationId: first.authorizationId }), /尚未关闭/);
    assert.ok(s.store.get('SELECT 1 FROM connector_authorizations WHERE id=?', first.authorizationId));
    failDelete = false;
    await s.client.cancelConnectorAuthorization.mutate({ authorizationId: first.authorizationId });
    assert.deepEqual(deleted, ['login-1']);
    const second = await begin();
    s.store.run('UPDATE connector_authorizations SET expires=0 WHERE id=?', second.authorizationId);
    await cleanupExpiredAuthorizations(s.engine);
    assert.ok(deleted.includes('login-2'));
    const third = await begin();
    await s.client.connectConnector.mutate({ name: 'connector.personal.example', authorizationId: third.authorizationId, expected_revision: '4', set: [] });
    assert.equal(s.store.get<any>('SELECT ba_id FROM connector_browser_sessions WHERE owner=?', 'alice')!.ba_id, 'login-3');
    await cleanupExpiredAuthorizations(s.engine);
    assert.equal(deleted.includes('login-3'), false, '不能删除连接器后续业务仍需复用的登录会话');
    await s.client.disconnectConnector.mutate({ name: 'connector.personal.example' });
    await cleanupExpiredAuthorizations(s.engine);
    assert.ok(deleted.includes('login-3'));
    assert.equal(s.store.get<any>('SELECT count(*) n FROM connector_browser_sessions')!.n, 0);
  } finally { await s.close(); }
});

test('列表刷新回收外部断开的登录会话，保留已连接和其他用户的浏览器', async () => {
  const s = await setup();
  try {
    for (const [owner, name, ba] of [['alice', 'connected', 'keep'], ['alice', 'removed', 'remove'], ['bob', 'removed', 'other']]) {
      s.store.run('INSERT INTO connector_browser_sessions(owner,name,ba_id) VALUES(?,?,?)', owner, `connector.personal.${name}`, ba);
    }
    const deleted: string[] = [];
    s.engine.blade.client = (() => ({
      json: async () => ({ connectors: [{ name: 'connector.personal.connected', display_name: '连接中', source: 'personal', operations: 1, connection: { status: 'connected' } }] }),
      sessions: { deleteSession: async (id: string) => { deleted.push(id); } },
    })) as unknown as typeof s.engine.blade.client;
    await s.client.connectors.query();
    const { cleanupExpiredAuthorizations } = await import('../server/connector-authorization.js');
    await cleanupExpiredAuthorizations(s.engine);
    assert.deepEqual(deleted, ['remove']);
    assert.deepEqual(s.store.all<{ ba_id: string }>('SELECT ba_id FROM connector_browser_sessions ORDER BY ba_id').map(r => r.ba_id), ['keep', 'other']);
  } finally { await s.close(); }
});

test('消息已接收尚在队列时，sent 快照已包含 working，避免处理提示闪断', async () => {
  const s = await setup();
  try {
    const main = s.store.main('alice');
    const state = { connection: 'connected', status: 'completed', isStreaming: false, errorMessage: null, messages: [], queue: { session_id: 'main', revision: 1, paused: false, pause_reason: null, items: [] as any[] } };
    const session = {
      getState: () => state,
      subscribe: () => () => {}, on: () => () => {},
      sendPrepared: async () => {
        state.queue.items = [{ id: 'accepted', status: 'pending' }];
        return { status: 'accepted', queueStatus: 'pending' };
      },
    };
    (s.engine as any).observe(main, session);
    const messageId = s.store.insertMessage('alice', 'user', '帮我查资料', []);
    const id = s.store.command('alice', main.id, 'user', { content: '帮我查资料', messageId });
    const command = s.store.get<any>('SELECT * FROM commands WHERE id=?', id)!;
    const snapshots: ReturnType<Engine['snapshot']>[] = [];
    const event = s.store.event.bind(s.store);
    s.store.event = (...args) => { snapshots.push(s.engine.snapshot('alice')); return event(...args); };
    await (s.engine as any).deliverPrepared(command, session, { sessionId: 'main', requestId: 'input', content: '帮我查资料', options: {} });
    const sent = snapshots.filter(snapshot => snapshot.messages.find(message => message.id === messageId)?.delivery === 'sent');
    assert.ok(sent.length > 0);
    assert.ok(sent.every(snapshot => snapshot.conversations.find(conversation => conversation.id === main.id)?.activity?.phase === 'working'));
  } finally { await s.close(); }
});


test('主会话接收确认到执行快照之间保持处理指示，权威状态接管后不再重亮', async () => {
  const s = await setup();
  try {
    const main = s.store.main('alice');
    const state = { status: 'completed', connection: 'connected', isStreaming: false, errorMessage: null,
      queue: { paused: false, items: [] }, messages: [] as any[] };
    let prepared: any;
    let end: () => void = () => {};
    const session = { getState: () => state, subscribe: () => () => {},
      on: (name: string, callback: () => void) => { if (name === 'chatEnd') end = callback; return () => {}; },
      prepareSend: (content: string, options: object) => prepared = { sessionId: 'ba-main', requestId: crypto.randomUUID(), content, options },
      sendPrepared: async () => ({ status: 'accepted', queueStatus: 'consumed' }),
    };
    s.engine.blade.connect = (async () => session) as any;
    s.engine.blade.ensureConfiguration = async () => true;
    (s.engine as any).observe(main, session);
    const flush = () => (s.engine as any).observations.get(main.id).flush();
    const activity = () => s.engine.snapshot('alice').conversations.find(c => c.id === main.id)!;
    const stages: boolean[] = [];
    s.store.changes.on('alice', () => {
      const snap = s.engine.snapshot('alice'); const message = snap.messages.at(-1);
      if (message?.role === 'user') stages.push(message.delivery === 'pending' ||
        activity().activity?.phase === 'working');
    });
    await s.client.send.mutate({ requestId: crypto.randomUUID(), content: '刷新后发送', attachments: [] });
    await (s.engine as any).process(main);
    assert.equal(s.store.messages('alice').at(-1)!.delivery, 'sent');
    flush(); // A stale completed snapshot must not clear the handoff.
    assert.equal(activity().activity?.phase, 'working');
    assert.ok(stages.length > 1 && stages.every(Boolean));
    state.status = 'running'; state.isStreaming = true; flush();
    state.status = 'waiting_for_input'; state.isStreaming = false; flush();
    assert.equal(activity().activity?.phase, 'waiting');
    for (const status of ['completed', 'failed', 'interrupted']) {
      state.status = status; flush();
      assert.equal(activity().activity?.phase, 'idle');
    }
    // Fast execution may arrive as a completed snapshot without an observed running event.
    s.store.command('alice', main.id, 'user', { content: '快速完成' });
    await (s.engine as any).process(main);
    assert.equal(activity().activity?.phase, 'working');
    state.messages.push({ role: 'user', client_request_id: prepared.requestId });
    state.status = 'completed'; flush();
    assert.equal(activity().activity?.phase, 'idle');
    state.messages = []; flush(); // Compaction cannot resurrect a settled handoff.
    assert.equal(activity().activity?.phase, 'idle');
    s.store.command('alice', main.id, 'user', { content: '执行前失败' });
    await (s.engine as any).process(main);
    end(); state.status = 'failed'; flush();
    assert.equal(activity().activity?.phase, 'idle');
  } finally { await s.close(); }
});
