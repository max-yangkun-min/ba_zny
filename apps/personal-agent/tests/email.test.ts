import { toolSource } from './support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BladeClient } from '@blade-hq/agent-client';
import { Store, type ConversationRow } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { EmailService, EMAIL_FOOTER } from '../server/email.js';
import { conversationTools } from '../server/tools.js';
import { createRouter } from '../server/router.js';
import { testConfig, TEST_BA_URL } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-email-'));
  let store = new Store(directory, { baUrl: TEST_BA_URL });
  for (const id of ['alice', 'bob', 'admin']) store.saveUser({ id, name: id, avatar: null }, 'test-token');
  const calls: { url: string; options: RequestInit }[] = [];
  let respond = async () => Response.json({ id: 'provider-email', last_event: 'delivered' });
  const fetcher = (async (url, options) => { calls.push({ url: String(url), options: options! }); return respond(); }) as typeof fetch;
  let time = Date.now();
  let email = new EmailService(store, fetcher, () => time);
  const engine = new Engine(store, testConfig({ dataDir: directory, publicUrl: 'http://localhost:3100' }));
  engine.wake = () => {};
  Object.defineProperty(engine, 'email', { get: () => email });
  let admin = true;
  engine.blade.client = owner => ({ auth: { getMe: async () => ({ is_admin: owner === 'admin' && admin }) } }) as unknown as BladeClient;
  const router = createRouter(engine);
  const caller = (owner?: string) => router.createCaller({ owner, engine });
  const tools = (owner: string, taskId: string | null = null) => {
    const task = taskId ? engine.delegation.delegate(owner, { title: '任务', instruction: '发邮件' }) : null;
    const conversation = task ? store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)! : store.main(owner);
    store.run('UPDATE conversations SET ba_id=? WHERE id=?', `ba-${conversation.id}`, conversation.id);
    const invocation = toolSource(store, conversation.id);
    const registered = conversationTools(engine, conversation);
    return { conversation, async call(name: string, input: Record<string, unknown>, sessionId = `ba-${conversation.id}`) {
      const result = await registered.find(tool => tool.name === name)!.handler(input, { signal: new AbortController().signal, ...invocation, sessionId });
      return { ...result, value: result.structuredContent as Record<string, unknown> | undefined };
    } };
  };
  return { get store() { return store; }, get email() { return email; }, engine, calls, caller, tools,
    respond: (fn: typeof respond) => { respond = fn; }, advance: (ms: number) => { time += ms; }, revoke: () => { admin = false; },
    restart: () => { store.close(); store = new Store(directory, { baUrl: TEST_BA_URL }); email = new EmailService(store, fetcher, () => time); },
    close: () => { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}
const input = { requestId: 'email-test-001', to: ['recipient@example.com'], subject: '报告', body: '见附件', html: '<html><body><p>见附件</p></body></html>' };
const noGuard = () => {};

test('管理员配置加密且不回显，撤权拒绝修改；身份隔离并跨重启、重置稳定', async () => {
  const s = setup();
  try {
    for (const owner of [undefined, 'alice']) {
      await assert.rejects(s.caller(owner).email.settings());
      await assert.rejects(s.caller(owner).email.configure({ enabled: true, apiKey: 'private-test-key' }));
    }
    const saved = await s.caller('admin').email.configure({ enabled: true, apiKey: 'private-test-key' });
    assert.deepEqual(saved, { enabled: true, keyConfigured: true, domain: 'agent-mail.bladeai.site' });
    assert.ok(!s.store.get<{ value: string }>('SELECT value FROM email_settings')!.value.includes('private-test-key'));
    const alice = await s.caller('alice').email.identity();
    assert.notEqual(alice.address, (await s.caller('bob').email.identity()).address);
    await s.store.reset('alice');
    s.restart();
    assert.equal((await s.email.identity('alice')).address, alice.address);
    assert.deepEqual(s.email.configuration(), saved);
    s.revoke();
    await assert.rejects(s.caller('admin').email.configure({ enabled: false }));
    assert.equal(s.email.configuration().enabled, true);
  } finally { s.close(); }
});

test('执行任务共用 PA 身份，管家委派发送，附件按用户隔离，声明覆盖正文和 HTML', async () => {
  const s = setup();
  try {
    s.email.configure(true, 'private-test-key');
    const main = s.tools('alice', 'sender');
    const worker = s.tools('alice', 'task-one');
    const bob = s.tools('bob', 'bob-sender');
    assert.deepEqual((await main.call('get_email_identity', {})).value, (await worker.call('get_email_identity', {})).value);
    const file = await s.store.saveFile('alice', 'report.txt', 'text/plain', Buffer.from('report'), s.store.main('alice').id);
    const args = { ...input, attachments: [{ name: 'report.txt', fileId: file.id }] };
    assert.equal((await main.call('send_email', args, 'forged-session')).isError, true);
    assert.equal((await bob.call('send_email', args)).isError, true);
    assert.equal(s.calls.length, 0);
    const sent = await worker.call('send_email', args);
    assert.equal(sent.value!.status, 'accepted');
    const message = JSON.parse(s.calls[0].options.body as string);
    assert.ok(message.from.includes((await s.email.identity('alice')).address));
    assert.ok(message.text.endsWith(EMAIL_FOOTER));
    assert.ok(message.html.includes(`<p>${EMAIL_FOOTER}</p></body>`));
    assert.equal(Buffer.from(message.attachments[0].content, 'base64').toString(), 'report');
    assert.equal(JSON.stringify(sent).includes('private-test-key'), false);
    assert.equal((await main.call('send_email', args)).value!.emailId, 'provider-email');
    assert.equal(s.calls.length, 1);
    assert.equal((await main.call('get_email_delivery', { requestId: input.requestId })).value!.status, 'delivered');
    await assert.rejects(s.email.delivery('bob', input.requestId), /找不到/);
    assert.equal((await main.call('send_email', { ...args, subject: '不同邮件' })).isError, true);
    await s.store.reset('alice');
    assert.equal((await worker.call('send_email', { ...args, requestId: 'stale-email' })).isError, true);
  } finally { s.close(); }
});

test('网络结果不确定后重启重试复用冻结正文、附件、密钥和幂等键，过期不再提交', async () => {
  const s = setup();
  try {
    s.email.configure(true, 'original-test-key');
    s.respond(async () => { throw new Error('private provider diagnostics original-test-key'); });
    const files = async () => [{ filename: 'f.txt', content: Buffer.from('original').toString('base64'), content_type: 'text/plain' }];
    await assert.rejects(s.email.send('alice', input, files, noGuard), /邮件服务暂不可达/);
    assert.equal((await s.email.delivery('alice', input.requestId)).status, 'uncertain');
    s.email.configure(true, 'rotated-test-key');
    s.restart();
    s.respond(async () => Response.json({ id: 'recovered-email' }));
    await s.email.send('alice', input, async () => { throw new Error('不应再次读取附件'); }, noGuard);
    assert.deepEqual(s.calls[1].options.headers, s.calls[0].options.headers);
    assert.equal(s.calls[1].options.body, s.calls[0].options.body);
    assert.equal((await s.email.send('alice', input, files, noGuard)).emailId, 'recovered-email');
    assert.equal(s.calls.length, 2);
    s.respond(async () => { throw new Error('network'); });
    const old = { ...input, requestId: 'old-email' };
    await assert.rejects(s.email.send('alice', old, files, noGuard));
    s.advance(24 * 3600_000);
    await assert.rejects(s.email.send('alice', old, files, noGuard), /人工核查/);
    assert.equal(s.calls.length, 3);
  } finally { s.close(); }
});

test('并发同一请求只发送一次，停止后保存已接受回执；停用后禁止新发送', async () => {
  const s = setup();
  try {
    s.email.configure(true, 'private-test-key');
    let finish!: (value: Response) => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    s.respond(() => { entered(); return new Promise(resolve => { finish = resolve; }); });
    let stopped = false;
    const guard = () => { if (stopped) throw new Error('任务已停止'); };
    const first = s.email.send('alice', input, async () => [], guard);
    const second = s.email.send('alice', input, async () => [], noGuard);
    await started;
    stopped = true;
    finish(Response.json({ id: 'accepted-after-stop' }));
    assert.equal((await first).emailId, 'accepted-after-stop');
    assert.equal((await second).emailId, 'accepted-after-stop');
    assert.equal(s.calls.length, 1);
    s.email.configure(false);
    await assert.rejects(s.email.send('alice', { ...input, requestId: 'disabled-email' }, async () => [], noGuard), /未启用/);
  } finally { s.close(); }
});

test('确定拒绝后修正密钥可用原 ID 重试；此前有未知结果则不能因后续拒绝换幂等键', async () => {
  const s = setup();
  try {
    s.email.configure(true, 'wrong-test-key');
    s.respond(async () => new Response('must not echo private diagnostics', { status: 401 }));
    await assert.rejects(s.email.send('alice', input, async () => [], noGuard), /明确未发送/);
    assert.equal((await s.email.delivery('alice', input.requestId)).status, 'rejected');
    s.email.configure(true, 'correct-test-key');
    s.restart();
    s.respond(async () => Response.json({ id: 'fixed-email' }));
    assert.equal((await s.email.send('alice', input, async () => { throw new Error('附件快照应保留'); }, noGuard)).emailId, 'fixed-email');
    const first = s.calls[0].options.headers as Record<string, string>;
    const second = s.calls[1].options.headers as Record<string, string>;
    assert.notEqual(first['Idempotency-Key'], second['Idempotency-Key']);
    assert.equal(second.Authorization, 'Bearer correct-test-key');
    assert.equal(s.calls[0].options.body, s.calls[1].options.body);

    const unknown = { ...input, requestId: 'unknown-before-rejection' };
    s.respond(async () => { throw new Error('lost response'); });
    await assert.rejects(s.email.send('alice', unknown, async () => [], noGuard));
    const headers = s.calls.at(-1)!.options.headers;
    s.respond(async () => new Response('', { status: 403 }));
    await assert.rejects(s.email.send('alice', unknown, async () => [], noGuard));
    assert.equal((await s.email.delivery('alice', unknown.requestId)).status, 'uncertain');
    s.email.configure(true, 'another-test-key');
    await assert.rejects(s.email.send('alice', unknown, async () => [], noGuard));
    assert.deepEqual(s.calls.at(-1)!.options.headers, headers);
    s.respond(async () => new Response('', { status: 403 }));
    await assert.rejects(s.email.delivery('alice', input.requestId), /Full access/);
    s.respond(async () => Response.json({ last_event: 'delivered' }));
    assert.equal((await s.email.delivery('alice', input.requestId)).status, 'delivered');
    assert.equal((s.calls.at(-1)!.options.headers as Record<string, string>).Authorization, 'Bearer another-test-key');
  } finally { s.close(); }
});

test('从未提交的 prepared 请求跨过 23 小时仍可发送，明确拒绝后修订邮件可使用新 ID', async () => {
  const s = setup();
  try {
    s.email.configure(true, 'private-test-key');
    s.respond(async () => new Response('', { status: 422 }));
    await assert.rejects(s.email.send('alice', input, async () => [], noGuard), /新邮件使用新 requestId/);
    s.store.run("UPDATE email_deliveries SET status='prepared',created_at=? WHERE owner=? AND request_id=?", Date.now() - 25 * 3600_000, 'alice', input.requestId);
    s.respond(async () => Response.json({ id: 'prepared-recovered' }));
    assert.equal((await s.email.send('alice', input, async () => [], noGuard)).emailId, 'prepared-recovered');
    assert.equal((await s.email.send('alice', { ...input, requestId: 'corrected-content', subject: '修订报告' }, async () => [], noGuard)).status, 'accepted');
  } finally { s.close(); }
});
