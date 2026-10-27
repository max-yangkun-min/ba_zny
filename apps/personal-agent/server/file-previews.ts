import type { FastifyInstance } from 'fastify';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { Store } from './store.js';
import { mimeFor } from './tools.js';

// Uploaded databases are untrusted; keep SQLite work off the server event loop.
const sqliteWorker = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
let db;
try {
  db = new DatabaseSync(workerData.path, { readOnly: true });
  db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF');
  const tables = db.prepare("SELECT name, type FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(t => ({ ...t, row_count: null }));
  const result = { tables };
  if (workerData.table) {
    if (!tables.some(t => t.name === workerData.table)) throw new Error('表不存在');
    const quoted = '"' + workerData.table.replaceAll('"', '""') + '"';
    const statement = db.prepare('SELECT * FROM ' + quoted + ' LIMIT 50 OFFSET ?');
    statement.setReadBigInts(true);
    const columns = db.prepare('PRAGMA table_xinfo(' + quoted + ')').all().filter(column => column.hidden !== 1).map(column => column.name);
    Object.assign(result, {
      table: workerData.table,
      create_sql: db.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get(workerData.table).sql,
      columns,
      rows: statement.all(workerData.offset).map(row => columns.map(name => { const value = row[name]; return typeof value === 'bigint' ? String(value) : value instanceof Uint8Array ? '[二进制 ' + value.length + ' 字节]' : value; })),
      total: db.prepare('SELECT COUNT(*) AS total FROM ' + quoted).get().total,
      offset: workerData.offset,
    });
  }
  parentPort.postMessage(result);
} catch {
  parentPort.postMessage({ error: '数据库无法预览，请下载原文件查看' });
} finally { db?.close(); }
`;

export function readSqlite(path: string, table?: string, offset = 0): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(sqliteWorker, { eval: true, workerData: { path, table, offset }, resourceLimits: { maxOldGenerationSizeMb: 64 } });
    const timeout = setTimeout(() => { void worker.terminate(); reject(new Error('数据库预览超时，请下载原文件查看')); }, 3000);
    worker.once('message', result => { clearTimeout(timeout); if (result.error) reject(new Error(result.error)); else resolve(result); });
    worker.once('error', error => { clearTimeout(timeout); reject(error); });
    worker.once('exit', code => { clearTimeout(timeout); if (code !== 0) reject(new Error('数据库预览失败')); });
  });
}

export function registerFilePreviews(app: FastifyInstance, store: Store) {
  app.get<{ Params: { id: string }; Querystring: { table?: string; offset?: string } }>('/api/files/:id/sqlite', async (request, reply) => {
    const owner = store.authenticate(request.cookies.pa_session); if (!owner) return reply.code(401).send({ error: '请先登录' });
    const file = store.file(owner, request.params.id); if (!file) return reply.code(404).send({ error: '文件不存在' });
    const offset = Number(request.query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) return reply.code(400).send({ error: '页码无效' });
    try { return await readSqlite(join(store.filesDir, file.id), request.query.table, offset); }
    catch { return reply.code(422).send({ error: '数据库无法预览，请下载原文件查看' }); }
  });
  app.get<{ Params: { id: string } }>('/api/files/:id/media', async (request, reply) => {
    const owner = store.authenticate(request.cookies.pa_session); if (!owner) return reply.code(401).send({ error: '请先登录' });
    const file = store.file(owner, request.params.id); if (!file) return reply.code(404).send({ error: '文件不存在' });
    const mime = file.mime.startsWith('audio/') || file.mime.startsWith('video/') ? file.mime : mimeFor(file.name);
    if (!mime.startsWith('audio/') && !mime.startsWith('video/')) return reply.code(415).send({ error: '此文件不是音视频' });
    reply.type(mime).header('Accept-Ranges', 'bytes').header('Content-Security-Policy', "sandbox; default-src 'none'");
    const range = request.headers.range;
    if (!range) return reply.header('Content-Length', file.size).send(store.fileStream(file.id));
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    const start = match?.[1] ? Number(match[1]) : Math.max(0, file.size - Number(match?.[2]));
    const end = match?.[1] && match[2] ? Math.min(Number(match[2]), file.size - 1) : file.size - 1;
    if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= file.size) return reply.code(416).header('Content-Range', `bytes */${file.size}`).send();
    return reply.code(206).header('Content-Range', `bytes ${start}-${end}/${file.size}`).header('Content-Length', end - start + 1).send(createReadStream(join(store.filesDir, file.id), { start, end }));
  });
}
