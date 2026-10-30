import type { FastifyInstance } from 'fastify';
import staticFiles from '@fastify/static';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export async function registerFrontend(app: FastifyInstance, root: string) {
  if (!existsSync(join(root, 'index.html'))) return;
  await app.register(staticFiles, { root, prefix: '/' });
  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split('?')[0];
    if (path.startsWith('/api/')) return reply.code(404).send({ error: '接口不存在' });
    if (path.startsWith('/assets/') || /\.[^/]+$/.test(path)) return reply.code(404).send({ error: '文件不存在' });
    // HTML must always discover the latest build; hashed assets can stay cached.
    return reply.header('Cache-Control', 'no-store').sendFile('index.html');
  });
  app.addHook('onSend', async (request, reply, payload) => {
    if (String(reply.getHeader('Content-Type')).startsWith('text/html')) reply.header('Cache-Control', 'no-store');
    return payload;
  });
}
