// Isolated HTTP/SQLite host for desktop/tests/message-attention.cjs.
// Start with --no-listen so importing createApp does not start the normal service.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/index.js';

const config = { port: 3100, publicUrl: 'http://127.0.0.1:3100', baUrl: 'http://127.0.0.1:1', dataDir: mkdtempSync(join(tmpdir(), 'pa-attention-data-')) };
const { app, engine, store } = await createApp(config);
// The browser exercises PA snapshot/SSE and native IPC, not model execution.
engine.wake = () => {};
const owner = 'desktop-attention-fixture';
store.saveUser({ id: owner, name: '提醒测试', avatar: null }, 'not-a-real-token');
store.saveModelSettings({ model: 'fixture-not-executed', reasoningLevel: null, thinking: false });
const main = store.main(owner);
store.insertMessage(owner, 'assistant', '这是一条历史消息。', [], { source: main.id });
const cookie = store.login(owner);
let blockChanges = false;
app.addHook('onRequest', async (request, reply) => {
  if (blockChanges && request.url.split('?')[0].endsWith('/changes')) return reply.code(503).send({ error: 'isolated SSE outage' });
});
app.get('/_test/ready', () => ({ cookie }));
app.post<{ Body: { role: 'user' | 'assistant'; content: string } }>('/_test/message', request => {
  const { role, content } = request.body;
  if (!['user', 'assistant'].includes(role)) throw new Error('Invalid fixture role');
  const messageId = store.insertMessage(owner, role, content, [], { source: main.id });
  store.run("UPDATE messages SET delivery='sent' WHERE id=?", messageId);
  store.event(owner);
  return { messageId };
});
app.post('/_test/state-event', () => { store.event(owner); return { ok: true }; });
app.post('/_test/disconnect', () => {
  blockChanges = true;
  setTimeout(() => app.server.closeAllConnections(), 100);
  return { ok: true };
});
app.post('/_test/reconnect', () => { blockChanges = false; return { ok: true }; });
const url = await app.listen({ host: '127.0.0.1', port: 0 });
config.publicUrl = url;
writeFileSync(process.argv[2], JSON.stringify({ url }));
