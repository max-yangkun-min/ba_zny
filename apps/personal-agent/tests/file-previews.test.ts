import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { Store } from '../server/store.js';
import { registerFilePreviews } from '../server/file-previews.js';
import { previewKind } from '../web/preview-kind.js';
import { testConfig } from './support.js';

test('预览按文件扩展名识别已有附件，即使保存的 MIME 是通用二进制', () => {
  for (const [extension, expected] of Object.entries({ XLSX: 'excel', xls: 'excel', docx: 'docx', pptx: 'ppt', ppt: 'ppt', csv: 'csv', tsv: 'csv', pdf: 'pdf', mp4: 'video', mp3: 'audio', db: 'sqlite', svg: 'image', html: 'html', md: 'markdown', py: 'text', zip: 'download' })) {
    assert.equal(previewKind({ name: `报告.${extension}`, mime: 'application/octet-stream' }), expected);
  }
});

test('SQLite 只读分页保留整数/空值，音视频 Range 正确且都隔离其他用户', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pa-previews-'));
  const store = new Store(directory, testConfig({ dataDir: directory }));
  const app = Fastify(); await app.register(cookie); registerFilePreviews(app, store);
  try {
    for (const owner of ['alice', 'bob']) store.saveUser({ id: owner, name: owner, avatar: null }, `token-${owner}`);
    const headers = { cookie: `pa_session=${store.login('alice')}` };
    const dbPath = join(directory, 'fixture.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE "report's data" (id INTEGER, note TEXT, payload BLOB); INSERT INTO "report's data" VALUES (9223372036854775807, NULL, X'00FF')`);
    db.close();
    const bytes = await readFile(dbPath);
    const file = await store.saveFile('alice', 'report.db', 'application/octet-stream', bytes, store.main('alice').id);
    const media = await store.saveFile('alice', 'clip.mp4', 'application/octet-stream', Buffer.from('0123456789'), store.main('alice').id);
    for (const suffix of [`${file.id}/sqlite`, `${media.id}/media`]) {
      assert.equal((await app.inject(`/api/files/${suffix}`)).statusCode, 401);
      assert.equal((await app.inject({ url: `/api/files/${suffix}`, headers: { cookie: `pa_session=${store.login('bob')}` } })).statusCode, 404);
    }
    const sqlite = `/api/files/${file.id}/sqlite`;
    assert.deepEqual((await app.inject({ url: sqlite, headers })).json().tables, [{ name: "report's data", type: 'table', row_count: null }]);
    const page = (await app.inject({ url: `${sqlite}?table=${encodeURIComponent("report's data")}`, headers })).json();
    assert.deepEqual(page.rows, [['9223372036854775807', null, '[二进制 2 字节]']]);
    assert.equal(page.total, 1);
    assert.deepEqual((await app.inject({ url: `${sqlite}?table=${encodeURIComponent("report's data")}&offset=50`, headers })).json().rows, []);
    assert.equal((await app.inject({ url: `${sqlite}?table=sqlite_schema`, headers })).statusCode, 422);
    assert.equal((await app.inject({ url: `${sqlite}?table=${encodeURIComponent('x"; DROP TABLE "report\'s data";--')}`, headers })).statusCode, 422);
    assert.equal((await app.inject({ url: `${sqlite}?offset=-1`, headers })).statusCode, 400);
    assert.deepEqual(await store.fileBytes(file.id), bytes);
    const url = `/api/files/${media.id}/media`;
    for (const [range, body, contentRange] of [['bytes=2-4', '234', 'bytes 2-4/10'], ['bytes=-3', '789', 'bytes 7-9/10'], ['bytes=8-', '89', 'bytes 8-9/10']]) {
      const response = await app.inject({ url, headers: { ...headers, range } });
      assert.equal(response.statusCode, 206); assert.equal(response.body, body); assert.equal(response.headers['content-range'], contentRange); assert.equal(response.headers['content-type'], 'video/mp4');
    }
    for (const range of ['bytes=20-', 'bytes=-0', 'bytes=5-2', 'bytes=0-1,3-4', 'garbage']) assert.equal((await app.inject({ url, headers: { ...headers, range } })).statusCode, 416);
    assert.equal((await app.inject({ url, headers })).body, '0123456789');
    assert.equal((await app.inject({ url: `/api/files/${file.id}/media`, headers })).statusCode, 415);
    assert.equal((await app.inject({ url: `/api/files/${media.id}/sqlite`, headers })).statusCode, 422);
  } finally { await app.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
});
