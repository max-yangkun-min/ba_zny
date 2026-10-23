import type { FastifyInstance } from 'fastify';
import { readFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { resolve, join } from 'node:path';
import { z } from 'zod';
import type { Config } from './config.js';
import type { Store } from './store.js';

const apkName = z.string().regex(/^Personal-Agent-[A-Za-z0-9._-]+\.apk$/);
export const androidRelease = z.object({
  versionCode: z.number().int().positive(), versionName: z.string().min(1).max(80),
  publishedAt: z.iso.datetime(), notes: z.string().min(1).max(10000),
  filename: apkName, size: z.number().int().positive(), sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type AndroidRelease = z.infer<typeof androidRelease>;

async function readRelease(directory: string) {
  const release = androidRelease.parse(JSON.parse(await readFile(join(directory, 'latest.json'), 'utf8')));
  const file = await stat(join(directory, release.filename));
  if (!file.isFile() || file.size !== release.size) throw new Error('Incomplete Android release');
  return release;
}
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

/** Android talks to PA; BA credentials and SDK history remain on this server. */
export function registerAndroid(app: FastifyInstance, config: Pick<Config, 'publicUrl'>, store: Store, directory = resolve('android-release')) {
  app.get('/api/android/release', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      const release = await readRelease(directory);
      return { ...release, downloadPage: `${config.publicUrl}/download/android`, url: `${config.publicUrl}/download/android/${release.filename}` };
    } catch { return reply.code(503).send({ error: '当前暂无可下载的 Android 版本，请稍后重试' }); }
  });
  app.get('/download/android', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store').header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
    let release: AndroidRelease | undefined;
    try { release = await readRelease(directory); } catch { reply.code(503); }
    return reply.type('text/html; charset=utf-8').send(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>个人助手 · Android 官方下载</title><style>body{font:17px/1.7 system-ui,sans-serif;max-width:680px;margin:40px auto;padding:0 24px;color:#202634;background:#f8f9fc}a{display:inline-block;padding:12px 20px;background:#263c66;color:white;border-radius:12px;text-decoration:none}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}small{overflow-wrap:anywhere}h1{font-size:28px}</style><h1>个人助手 Android 官方下载</h1>${release ? `<p>当前版本：${escapeHtml(release.versionName)}（${release.versionCode}）<br>发布时间：${escapeHtml(release.publishedAt)}</p><a href="/download/android/${encodeURIComponent(release.filename)}">下载 Android 安装包</a><h2>更新说明</h2><pre>${escapeHtml(release.notes)}</pre><small>安装包大小：${(release.size / 1024 / 1024).toFixed(1)} MB<br>SHA-256：${release.sha256}</small>` : '<p>当前暂无可下载的 Android 版本，请稍后刷新重试。</p>'}<h2>如何安装</h2><ol><li>使用手机浏览器下载官方安装包。</li><li>打开安装包；若系统询问，允许当前浏览器“安装未知应用”，再返回继续安装。</li><li>更新时选择覆盖安装，保留现有登录和数据，无需先卸载。</li></ol><p>安装后可在 App 顶部“设置”查看当前版本并检查更新。安装失败时请重新下载，或检查手机存储空间和安装权限。</p></html>`);
  });
  app.get<{ Params: { filename: string } }>('/download/android/:filename', async (request, reply) => {
    const filename = apkName.safeParse(request.params.filename);
    if (!filename.success) return reply.code(404).send({ error: '安装包不存在' });
    // Keep versioned packages immutable. Old download links may remain usable after a release.
    const path = join(directory, filename.data);
    try {
      const file = await stat(path);
      if (!file.isFile()) throw new Error('Not a file');
      return reply.type('application/vnd.android.package-archive').header('Content-Length', file.size)
        .header('Content-Disposition', `attachment; filename="${filename.data}"`).send(createReadStream(path));
    } catch { return reply.code(404).send({ error: '安装包不存在，请返回下载页重新下载' }); }
  });
  app.get<{ Querystring: { after?: string } }>('/api/android/messages', async (request, reply) => {
    const owner = store.authenticate(request.cookies.pa_session);
    if (!owner) return reply.code(401).send({ error: '请重新登录' });
    const after = request.query.after === undefined ? undefined : Number(request.query.after);
    if (after !== undefined && (!Number.isSafeInteger(after) || after < 0)) return reply.code(400).send({ error: '消息位置无效，请重新连接' });
    const latest = store.get<{ sequence: number }>('SELECT coalesce(max(sequence),0) sequence FROM messages WHERE owner=?', owner)!.sequence;
    if (after === undefined) return { owner, cursor: latest, messages: [] };
    const rows = store.all<{ id: string; sequence: number; content: string; attachments: string }>("SELECT id,sequence,content,attachments FROM messages WHERE owner=? AND role='assistant' AND sequence>? ORDER BY sequence LIMIT 50", owner, after);
    return { owner, cursor: rows.length === 50 ? rows.at(-1)!.sequence : latest, messages: rows.map(row => ({ id: row.id, sequence: row.sequence, content: row.content.slice(0, 240) || (JSON.parse(row.attachments).length ? '助手发来了附件' : '助手有新消息') })) };
  });
}
