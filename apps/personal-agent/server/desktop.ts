import { listAccountComputers } from './device-context.js';
import type { FastifyInstance } from 'fastify';
import type { Config } from './config.js';
import type { Engine } from './engine.js';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** The desktop main process calls these routes using its PA cookie session. */
export function registerDesktop(app: FastifyInstance, config: Config, engine: Engine) {
  app.get('/api/desktop/browser-status', async (request, reply) => {
    const owner = engine.store.authenticate(request.cookies.pa_session);
    if (!owner) return reply.code(401).send({ error: '请先登录' });
    try {
      const status = await engine.blade.client(owner).json<{ online: boolean; clients?: { build_id?: string | null }[] }> ('GET', '/api/browser/clients');
      return { online: status.online === true, clients: (status.clients ?? []).map(client => ({ build_id: typeof client.build_id === 'string' ? client.build_id : null })) };
    } catch { return reply.code(502).send({ error: '暂时无法检查浏览器连接，请重试' }); }
  });
  app.get('/api/desktop/browser-extension.zip', async (request, reply) => {
    const owner = engine.store.authenticate(request.cookies.pa_session);
    if (!owner) return reply.code(401).send({ error: '请先登录' });
    try {
      const response = await engine.blade.client(owner).fetch('GET', '/api/browser/extension.zip', { signal: AbortSignal.timeout(60000) });
      if (!response.ok) return reply.code(502).send({ error: '插件下载暂不可用，请重试' });
      const bytes = Buffer.from(await response.arrayBuffer());
      return reply.type('application/zip').header('Content-Disposition', 'attachment; filename="blade-browser-extension.zip"').send(bytes);
    } catch { return reply.code(502).send({ error: '插件下载暂不可用，请重试' }); }
  });
  app.get<{ Params: { file: string } }>('/api/desktop/updates/:file', async (request, reply) => {
    const name = request.params.file;
    if (!/^(latest\.yml|Personal-Agent-\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?-x64-Setup\.exe(?:\.blockmap)?)$/.test(name)) {
      return reply.code(404).send({ error: '更新文件不存在' });
    }
    // `dataDir` is scoped to the configured BA host in production. Keep the
    // feed at the unscoped data root so one published installer is shared by
    // all PA state directories, while retaining the direct path for tests and
    // older deployments that used an already-scoped dataDir.
    const candidates = [join(resolve(config.dataDir), 'desktop-updates', name), join(resolve(config.dataDir), '..', 'desktop-updates', name)];
    for (const path of candidates) {
      try {
        const file = await stat(path);
        if (!file.isFile()) continue;
        return reply.type(name.endsWith('.yml') ? 'text/yaml' : 'application/octet-stream')
          .header('Content-Length', file.size).send(createReadStream(path));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return reply.code(404).send({ error: '更新尚未发布' });
  });
  app.get('/api/desktop/config', () => ({ baUrl: config.baUrl }));
  app.get('/api/desktop/computers', async (request, reply) => {
    const owner = engine.store.authenticate(request.cookies.pa_session);
    if (!owner) return reply.code(401).send({ error: '请先登录' });
    try {
      const computers = await listAccountComputers(engine.blade.client(owner));
      return { computers: computers.map(computer => ({
        id: computer.id,
        label: computer.label,
        hostname: computer.hostname ?? null,
        os: computer.os ?? null,
        online: computer.online,
      })) };
    } catch {
      return reply.code(502).send({ error: '暂时无法读取这台电脑的连接状态' });
    }
  });
  app.post('/api/desktop/pair', async (request, reply) => {
    const owner = engine.store.authenticate(request.cookies.pa_session);
    if (!owner) return reply.code(401).send({ error: '请先登录' });
    try {
      const { key } = await engine.blade.client(owner).json<{ key: string | null }>('POST', '/api/daemon/key/ensure');
      if (!key) return reply.code(502).send({ error: '暂时无法取得本机连接凭据' });
      return { userId: owner, baUrl: config.baUrl, daemonKey: key };
    } catch {
      return reply.code(502).send({ error: '本机配对服务暂时不可用，请稍后重试' });
    }
  });
}
