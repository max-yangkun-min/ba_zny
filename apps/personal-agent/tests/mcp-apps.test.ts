import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BladeApiError } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';
import { Store } from '../server/store.js';
import { conversationTools } from '../server/tools.js';
import { testConfig, toolSource } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-mcp-apps-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  const engine = new Engine(store, config);
  engine.wake = () => {};
  engine.prepareMain = () => {};
  for (const owner of ['alice', 'bob']) store.saveUser({ id: owner, name: owner, avatar: null }, 'test-token');
  const mainWithSession = (owner: string) => {
    const created = store.main(owner);
    const baId = `ba-${created.id}`;
    store.run('UPDATE conversations SET ba_id=? WHERE id=?', baId, created.id);
    return store.conversation(created.id)!;
  };
  return {
    store,
    engine,
    mainWithSession,
    caller: (owner = 'alice') => createRouter(engine).createCaller({ owner, engine }),
    close: () => { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

const sampleMcpAppData = (sourceId: string) => ({
  sourceId,
  resourceUri: 'ui://crm/card',
  mimeType: 'text/html;profile=mcp-app',
  resourceMeta: { ui: { csp: { connectDomains: [] } } },
  toolInput: {},
  toolResult: {},
});

test('ledger.finish 从 BA 持久 tool_ui 投影到工作详情且不污染时间线', async () => {
  const s = setup();
  try {
    const conversation = s.mainWithSession('alice');
    const commandId = randomUUID();
    const requestId = 'req-mcp-1';
    const executionId = 'exec-mcp-1';
    const payload = { content: '查看客户面板', requestId };
    s.store.run('INSERT INTO commands(id,owner,conversation_id,kind,payload,status,created_at) VALUES(?,?,?,?,?,?,?)', commandId, 'alice', conversation.id, 'user', JSON.stringify(payload), 'sent', new Date().toISOString());
    s.store.ledger.track('alice', conversation, commandId, 'user', payload);
    s.store.ledger.prepare(commandId, requestId);
    s.store.ledger.consume(commandId, executionId);

    const sourceId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    // Include a tool_ui entry without input_run_id (real legacy/untagged runner shape) to verify ownership still binds via tool_call_id.
    s.store.ledger.finish(commandId, executionId, [
      { kind: 'message', input_run_id: executionId, input_request_id: requestId, timestamp: '2026-12-04T04:00:00Z', message: { role: 'assistant', tool_calls: [{ id: 'tc-1', function: { name: 'crm:show', arguments: '{"id":"42"}' } }] } },
      { kind: 'message', input_run_id: executionId, input_request_id: requestId, timestamp: '2026-12-04T04:00:01Z', message: { role: 'tool', tool_call_id: 'tc-1', content: 'ok' } },
      { kind: 'tool_ui', data: { tool_call_id: 'tc-1', ui: { target: 'inline', height: 360, title: '客户面板', resourceUri: 'ui://crm/card', mcpApp: sampleMcpAppData(sourceId) } } },
      { kind: 'run_end', run_id: executionId, status: 'completed', output: '完成' },
    ]);

    // Standard MCP App stays in work tool details until explicitly published.
    assert.equal(s.store.messages('alice').length, 0);
    const run = s.store.ledger.run(commandId)!;
    const steps = s.store.ledger.steps('alice', run.activity_id);
    assert.equal(steps.length, 1);
    const detail = s.store.ledger.toolDetail('alice', run.activity_id, steps[0].id)!;
    assert.ok(detail.mcpApp, '工作详情应包含标准 MCP App 引用');
    assert.equal(detail.mcpApp.sourceId, sourceId);
    assert.equal(detail.mcpApp.title, '客户面板');
    assert.equal(detail.mcpApp.height, 360);

    // Re-running finish is idempotent and keeps the same PA cardId.
    const firstCardId = detail.mcpApp.cardId;
    s.store.ledger.finish(commandId, executionId, [
      { kind: 'message', input_run_id: executionId, input_request_id: requestId, timestamp: '2026-12-04T04:00:00Z', message: { role: 'assistant', tool_calls: [{ id: 'tc-1', function: { name: 'crm:show', arguments: '{"id":"42"}' } }] } },
      { kind: 'tool_ui', input_run_id: executionId, input_request_id: requestId, data: { tool_call_id: 'tc-1', ui: { target: 'inline', height: 360, title: '客户面板', resourceUri: 'ui://crm/card', mcpApp: sampleMcpAppData(sourceId) } } },
      { kind: 'run_end', run_id: executionId, status: 'completed', output: '完成' },
    ]);
    const detailAfter = s.store.ledger.toolDetail('alice', run.activity_id, steps[0].id)!;
    assert.equal(detailAfter.mcpApp?.cardId, firstCardId);
  } finally { s.close(); }
});

test('send_user_message 显式发布 MCP App 到时间线（含 BA 历史回查）并支持安全代理与重置隔离', async () => {
  const s = setup();
  try {
    const conversation = s.mainWithSession('alice');
    const sourceId = '11223344556677889900aabbccddeeff';
    let callCount = 0;
    let revoked = false;
    const fakeClient = {
      jsonFromInit: async (path: string) => {
        if (path.includes('/messages?tool_call_id=tc-live')) {
          return [{
            kind: 'tool_ui',
            data: { tool_call_id: 'tc-live', ui: { target: 'inline', height: 400, title: '实时看板', resourceUri: 'ui://crm/card', mcpApp: sampleMcpAppData(sourceId) } },
          }];
        }
        return [];
      },
      sessions: {
        getMcpApp: async (sessionId: string, src: string) => {
          assert.equal(sessionId, conversation.ba_id);
          assert.equal(src, sourceId);
          return {
            ...sampleMcpAppData(sourceId),
            html: '<main>dashboard</main>',
            plugin: 'crm-plugin',
          };
        },
        callMcpApp: async (sessionId: string, src: string, body: { request_id: string; name: string; arguments: Record<string, unknown> }) => {
          assert.equal(sessionId, conversation.ba_id);
          assert.equal(src, sourceId);
          if (revoked) throw new BladeApiError(new Response(null, { status: 409 }), '插件权限已撤销');
          callCount++;
          return { response: { content: [{ type: 'text', text: `called:${body.name}` }] }, replayed: callCount > 1 };
        },
      },
    };
    (s.engine.blade as unknown as { client: () => unknown }).client = () => fakeClient;

    const sendTool = conversationTools(s.engine, conversation).find(item => item.name === 'send_user_message')!;
    const published = await sendTool.handler(
      { requestId: 'pub-mcp-app-1', content: '这是你的看板：', mcpApp: { toolCallId: 'tc-live' } },
      { sessionId: conversation.ba_id!, ...toolSource(s.store, conversation.id), signal: new AbortController().signal },
    );
    assert.equal(published.isError, undefined);
    const messageId = (published.structuredContent as { messageId: string }).messageId;
    const msg = s.store.messages('alice').find(item => item.id === messageId)!;
    assert.equal(msg.content, '这是你的看板：');
    assert.ok(msg.mcpApp, '显式发布后时间线消息应携带 mcpApp');
    assert.equal(msg.mcpApp.sourceId, sourceId);
    assert.equal(msg.mcpApp.title, '实时看板');
    const cardId = msg.mcpApp.cardId;

    // Owner proxy works; cross-owner access is denied.
    const alice = s.caller('alice');
    const bob = s.caller('bob');
    const archive = await alice.mcpApps.get({ cardId });
    assert.equal(archive.html, '<main>dashboard</main>');
    await assert.rejects(() => bob.mcpApps.get({ cardId }), /找不到对应的应用卡片/);

    // Non-replayed call emits mcp-app event; replayed call stays idempotent; revoked plugin maps to CONFLICT.
    const cursorBefore = s.store.cursor('alice');
    const firstCall = await alice.mcpApps.callTool({ cardId, requestId: 'req-call-1', name: 'refresh', arguments: { page: 1 } });
    assert.equal(firstCall.replayed, false);
    assert.ok(s.store.cursor('alice') > cursorBefore);

    const replayCall = await alice.mcpApps.callTool({ cardId, requestId: 'req-call-1', name: 'refresh', arguments: { page: 1 } });
    assert.equal(replayCall.replayed, true);

    revoked = true;
    await assert.rejects(() => alice.mcpApps.callTool({ cardId, requestId: 'req-call-2', name: 'refresh', arguments: {} }), (err: { code?: string }) => err.code === 'CONFLICT');

    // Resetting assistant clears old MCP App cards and blocks stale card access.
    await s.store.reset('alice');
    await assert.rejects(() => alice.mcpApps.get({ cardId }), /找不到对应的应用卡片/);
  } finally { s.close(); }
});

test('BA 历史查询失败时不固化空回执，且双标识查询要求两者同时匹配', async () => {
  const s = setup();
  try {
    const conversation = s.mainWithSession('alice');
    s.store.upsertMcpAppCard('alice', {
      conversationId: conversation.id,
      baSessionId: conversation.ba_id!,
      toolCallId: 'tc-a',
      sourceId: 'src-a',
      title: '卡片 A',
      height: 320,
    });
    assert.ok(s.store.mcpAppCardForConversation('alice', conversation.id, { sourceId: 'src-a', toolCallId: 'tc-a' }));
    assert.equal(s.store.mcpAppCardForConversation('alice', conversation.id, { sourceId: 'src-a', toolCallId: 'tc-other' }), undefined);

    (s.engine.blade as unknown as { client: () => unknown }).client = () => ({
      jsonFromInit: async () => { throw new Error('BA 临时不可达'); },
    });
    const sendTool = conversationTools(s.engine, conversation).find(item => item.name === 'send_user_message')!;
    const failed = await sendTool.handler(
      { requestId: 'pub-retryable-1', mcpApp: { toolCallId: 'tc-missing' } },
      { sessionId: conversation.ba_id!, ...toolSource(s.store, conversation.id), signal: new AbortController().signal },
    );
    assert.equal(failed.isError, true);
    assert.equal(s.store.messages('alice').length, 0);

    // Pure mcpApp publication with empty BA history must fail retryably without locking an empty receipt.
    let historyReady = false;
    (s.engine.blade as unknown as { client: () => unknown }).client = () => ({
      jsonFromInit: async () => historyReady ? [{
        kind: 'tool_ui',
        data: {
          tool_call_id: 'tc-late',
          ui: {
            title: '延迟落地卡片',
            height: 360,
            mcpApp: { sourceId: 'src-late', resourceUri: 'ui://demo/late', mimeType: 'text/html;profile=mcp-app', resourceMeta: {}, toolInput: {}, toolResult: {} },
          },
        },
      }] : [],
    });
    const ctx = () => ({ sessionId: conversation.ba_id!, ...toolSource(s.store, conversation.id), signal: new AbortController().signal });
    const firstTry = await sendTool.handler({ requestId: 'pub-card-only-1', mcpApp: { toolCallId: 'tc-late' } }, ctx());
    assert.equal(firstTry.isError, true);
    assert.equal(s.store.messages('alice').length, 0);

    historyReady = true;
    const secondTry = await sendTool.handler({ requestId: 'pub-card-only-1', mcpApp: { toolCallId: 'tc-late' } }, ctx());
    assert.equal(secondTry.isError, undefined);
    const publishedId = (secondTry.structuredContent as { messageId?: string }).messageId;
    assert.ok(publishedId);
    assert.equal(s.store.messages('alice').length, 1);

    const thirdTry = await sendTool.handler({ requestId: 'pub-card-only-1', mcpApp: { toolCallId: 'tc-late' } }, ctx());
    assert.equal(thirdTry.isError, undefined);
    assert.equal((thirdTry.structuredContent as { messageId?: string }).messageId, publishedId);
    assert.equal(s.store.messages('alice').length, 1);
  } finally { s.close(); }
});
