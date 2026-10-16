// PA-only load. BA states are supplied in memory; HTTP clients run in a separate process.
import { spawn } from 'node:child_process';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentSession, SessionState } from '@blade-hq/agent-client';
process.argv.push('--no-listen');
const { createApp } = await import('../server/index.js');
const users = Number(process.argv[2] ?? 40);
const seconds = Number(process.argv[3] ?? 10);
if (!Number.isSafeInteger(users) || users < 1 || !Number.isFinite(seconds) || seconds < 1) throw new Error('Expected positive users and seconds');
const directory = await mkdtemp(join(tmpdir(), 'pa-perf-'));
const { app, store, engine } = await createApp({ port: 0, publicUrl: 'http://localhost', baUrl: 'http://ba.test', dataDir: directory });
app.log.level = 'silent';
const fileIds: string[] = [];
const sessions: { state: SessionState; update: () => void }[] = [];
const cookies: string[] = [];
const connected = new Map<string, AgentSession>();
engine.blade.connect = async id => connected.get(id)!;
engine.blade.ensureConfiguration = async () => true;
engine.blade.needsConfigurationSync = () => false;
const body = 'x'.repeat(4096);
for (let i = 0; i < users; i++) {
  const owner = `user-${i}`; store.saveUser({ id: owner, name: owner, avatar: null }, 'test-token');
  const conversation = store.main(owner); cookies.push(store.login(owner));
  store.transaction(() => {
    for (let n = 0; n < 100; n++) store.insertMessage(owner, n % 2 ? 'assistant' : 'user', 'timeline '.repeat(32), []);
    for (let n = 0; n < 25; n++) {
      const id = randomUUID();
      const stamp = new Date().toISOString();
      store.run('INSERT INTO tasks(id,owner,title,instruction,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', id, owner, 'past work', 'done', 'succeeded', stamp, stamp);
      const past = store.createConversation(owner, 'past work', id);
      store.run("UPDATE conversations SET ba_id=?,status='completed' WHERE id=?", `past-${id}`, past.id);
      store.run("INSERT INTO commands(id,owner,conversation_id,kind,payload,status,created_at) VALUES(?,?,?,'instruction','{}','sent',?)", randomUUID(), owner, past.id, stamp);
    }
  });
  store.run("UPDATE conversations SET ba_id=?,status='running' WHERE id=?", `ba-${i}`, conversation.id);
  fileIds.push((await store.saveFile(owner, 'load.bin', 'application/octet-stream', Buffer.alloc(1024 * 1024), store.main(owner).id)).id);
  const state = { messages: Array.from({ length: 100 }, (_, n) => ({ entry_id: `entry-${n}`, role: 'assistant', content: body, status: 'completed' })), status: 'running', isStreaming: true, connection: 'connected', errorMessage: null, queue: { items: [] } } as unknown as SessionState;
  const sample = { state, update: () => {} }; sessions.push(sample);
  const fake = { getState: () => state, subscribe: (fn: () => void) => { sample.update = fn; return () => {}; }, on: () => () => {} } as unknown as AgentSession;
  // biome-ignore lint/complexity/useLiteralKeys: Exercise PA observation without a BA network dependency.
  engine['observe'](conversation, fake);
  connected.set(conversation.id, fake);
}
engine.start();
const address = await app.listen({ port: 0, host: '127.0.0.1' });
await new Promise(resolve => setTimeout(resolve, 700)); // Persist initial history before measurement.
const delay = monitorEventLoopDelay({ resolution: 10 }); delay.enable();
const cpu = process.cpuUsage();
const start = performance.now(); let tick = 0;
const stream = setInterval(() => {
  tick++;
  for (const sample of sessions) {
    const last = sample.state.messages.at(-1)!;
    sample.state.messages = [...sample.state.messages.slice(0, -1), { ...last, content: `${body}${tick}` }]; sample.update();
  }
}, 100);
const worker = spawn(process.execPath, ['-e', `
  process.once('message', async ({ address, cookies, fileIds, seconds }) => {
  const end = Date.now() + seconds * 1000; const latencies = []; let errors = 0, bytes = 0, downloads = 0, uploads = 0;
  Promise.all(cookies.map(async (cookie, i) => {
    let cycle = 0;
    while (Date.now() < end) {
      const start = performance.now();
      try {
        const response = await fetch(address + '/api/trpc/snapshot', { signal: AbortSignal.timeout(10000), headers: { cookie: 'pa_session=' + cookie } });
        const responseBytes = (await response.arrayBuffer()).byteLength; bytes += responseBytes; if (!response.ok) errors++;
        if (++cycle % 4 === 0) {
          const file = await fetch(address + '/api/files/' + fileIds[i], { signal: AbortSignal.timeout(10000), headers: { cookie: 'pa_session=' + cookie } });
          const fileBytes = (await file.arrayBuffer()).byteLength; bytes += fileBytes; if (fileBytes !== 1024 * 1024) errors++; if (!file.ok) errors++; downloads++;
        }
        if (cycle % 8 === 0) {
          const body = new FormData(); body.set('file', new Blob([new Uint8Array(1024 * 1024)]), 'upload.bin');
          const upload = await fetch(address + '/api/files', { method: 'POST', signal: AbortSignal.timeout(10000), headers: { cookie: 'pa_session=' + cookie, origin: 'http://localhost' }, body });
          await upload.arrayBuffer(); if (!upload.ok) errors++; uploads++;
        }
      } catch { errors++; }
      latencies.push(performance.now() - start); await new Promise(resolve => setTimeout(resolve, 250));
    }
  })).then(() => { latencies.sort((a,b) => a-b); process.send({ requests: latencies.length, downloads, uploads, errors, bytes, cycleP50: latencies[Math.floor(latencies.length*.5)], cycleP95: latencies[Math.floor(latencies.length*.95)], cycleP99: latencies[Math.floor(latencies.length*.99)] }); process.disconnect(); });
  });
`], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
worker.send({ address, cookies, fileIds, seconds });
try {
  const result = await new Promise<Record<string, unknown>>((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); worker.once('exit', code => reject(new Error(`Load client exited before its result (${code})`))); });
  const used = process.cpuUsage(cpu);
  console.log(JSON.stringify({ users, historyPerUser: 100, completedTasksPerUser: 25, bytesPerMessage: 4096, elapsedMs: performance.now() - start, streamTicks: tick, ...result, eventLoopP95Ms: delay.percentile(95) / 1e6, eventLoopP99Ms: delay.percentile(99) / 1e6, eventLoopMaxMs: delay.max / 1e6, cpuMs: (used.user + used.system) / 1000, rssMB: process.memoryUsage().rss / 1048576 }, null, 2));
} finally {
  clearInterval(stream); delay.disable(); worker.kill(); await app.close(); await rm(directory, { recursive: true, force: true });
}
