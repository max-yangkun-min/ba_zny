import type { FastifyInstance } from 'fastify';
import type { Config } from './config.js';
import type { Engine } from './engine.js';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** The desktop main process calls these routes using its PA cookie session. */
export function registerDesktop(app: FastifyInstance, config: Config, engine: Engine) {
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
