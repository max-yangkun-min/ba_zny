import type { Store } from '../server/store.js';
export const TEST_BA_URL = 'http://ba.test';

export function testConfig<T extends { dataDir: string }>(overrides: T) {
  return { port: 3100, publicUrl: 'http://localhost:3100', baUrl: TEST_BA_URL, ...overrides };
}

export function toolSource(store: Store, conversationId: string) {
  let row = store.get<{ command_id: string; request_id: string | null; execution_id: string | null }>('SELECT * FROM activity_runs WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1', conversationId);
  if (!row) {
    const owner = store.conversation(conversationId)!.owner;
    const commandId = store.command(owner, conversationId, 'user', { content: '测试执行' });
    store.run("UPDATE commands SET status='sent',kind='fixture' WHERE id=?", commandId);
    row = { command_id: commandId, request_id: null, execution_id: null };
  }
  const requestId = row.request_id ?? `request-${row.command_id}`;
  const executionId = row.execution_id ?? `execution-${row.command_id}`;
  store.ledger.prepare(row.command_id, requestId);
  store.ledger.bind(conversationId, executionId, requestId);
  store.run("UPDATE activity_runs SET status='completed',reported=1 WHERE command_id=?", row.command_id);
  store.run("DELETE FROM commands WHERE id=? AND kind='fixture'", row.command_id);
  return { requestId, executionId, toolCallId: crypto.randomUUID() };
}

/** Unit fixtures already replace BA delivery; replace its provenance transport too.
 * Real provenance persistence is covered separately. This is not E2E evidence. */
export function offlineActionOrigins(engine: import('../server/engine.js').Engine) {
  engine.blade.bindInputOrigins = async () => {};
  engine.blade.executionOrigins = async () => undefined;
}

/** A real persisted owner message for tests that intentionally change settings. */
export function ownerToolSource(store: Store, conversationId: string) {
  const owner = store.conversation(conversationId)!.owner;
  const content = '请按我本人的要求更新设置';
  const latest = store.get<{kind:string;payload:string}>('SELECT kind,payload FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1', conversationId);
  if (latest?.kind === 'user' && JSON.parse(latest.payload).ownerInput === true && JSON.parse(latest.payload).content === content) return toolSource(store, conversationId);
  const messageId = store.insertMessage(owner, 'user', content, []);
  store.command(owner, conversationId, 'user', { messageId, content, ownerInput: true });
  return toolSource(store, conversationId);
}
