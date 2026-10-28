import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import staticFiles from '@fastify/static';
import { fastifyTRPCPlugin, type CreateFastifyContextOptions } from '@trpc/server/adapters/fastify';
import type { TRPCError } from '@trpc/server';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import { Store } from './store.js';
import { Engine } from './engine.js';
import { context, createRouter } from './router.js';
import { registerAuth } from './auth.js';
import { registerDesktop } from './desktop.js';
import { mimeFor } from './tools.js';
import { registerFilePreviews } from './file-previews.js';
import { registerPush } from './push.js';
import { registerBrowser } from './browser.js';
import { registerAndroid } from './android.js';
import { registerToolMedia } from './tool-media.js';

export async function createApp(config = loadConfig()) {
  const store = new Store(config.dataDir, config); const engine = new Engine(store, config);
  const app = Fastify({ logger: { level: 'info', redact: ['req.headers.authorization', 'req.headers.cookie'], serializers: {
    req: request => ({ method: request.method, url: request.url?.startsWith('/api/push/') ? '/api/push/[REDACTED]' : request.url, hostname: request.hostname, remoteAddress: request.ip }),
  } }, bodyLimit: 2 * 1024 * 1024 });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024, files: 1 } });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'same-origin');
    if (request.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
    const serverToServer = request.url.startsWith('/api/push/');
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) && !serverToServer && request.headers.origin !== config.publicUrl) return reply.code(403).send({ error: '请求来源不匹配' });
  });
  await registerBrowser(app, engine, config);
  registerAuth(app, config, engine);
  registerDesktop(app, config, engine);
  registerPush(app, engine);
  registerAndroid(app, config, store);
  registerFilePreviews(app, store);
  registerToolMedia(app, engine);
  app.get('/api/health', () => ({ ok: true }));
  app.post('/api/files', async (request, reply) => {
    const owner = store.authenticate(request.cookies.pa_session); if (!owner) return reply.code(401).send({ error: '请先登录' });
    if (engine.isResetting(owner)) return reply.code(409).send({ error: '助手正在重置，请稍后上传附件' });
    const conversationId = store.main(owner).id;
    const file = await request.file(); if (!file) return reply.code(400).send({ error: '请选择文件' });
    const bytes = await file.toBuffer();
    const name = file.filename.replace(/[/\\\r\n\x00]/g, '_').slice(0, 200) || '附件';
    try { return await store.saveFile(owner, name, mimeFor(name), bytes, conversationId); }
    catch (error) {
      if (!store.conversation(conversationId)) return reply.code(409).send({ error: '助手已重置，请重新上传附件' });
      throw error;
    }
  });
  app.get<{ Params: { id: string } }>('/api/files/:id', async (request, reply) => {
    const owner = store.authenticate(request.cookies.pa_session); if (!owner) return reply.code(401).send({ error: '请先登录' });
    const file = store.file(owner, request.params.id); if (!file) return reply.code(404).send({ error: '文件不存在' });
    return reply.type('application/octet-stream').header('Content-Length', file.size).header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`).header('Content-Security-Policy', "sandbox; default-src 'none'").send(store.fileStream(file.id));
  });
  await app.register(fastifyTRPCPlugin, { prefix: '/api/trpc', trpcOptions: { router: createRouter(engine), createContext: ({ req }: CreateFastifyContextOptions) => context(req, engine), onError: ({ error }: { error: TRPCError }) => { if (error.code === 'INTERNAL_SERVER_ERROR') app.log.error({ message: engine.safeError(error) }, 'API error'); } } });
  if (existsSync(resolve('dist/web/index.html'))) {
    await app.register(staticFiles, { root: resolve('dist/web'), prefix: '/' });
    app.setNotFoundHandler((request, reply) => request.url.startsWith('/api/') ? reply.code(404).send({ error: '接口不存在' }) : reply.sendFile('index.html'));
  }
  app.addHook('onClose', async () => { await engine.drain(); engine.close(); store.close(); });
  return { app, engine, store };
}
if (!process.argv.includes('--no-listen')) {
  const { app, engine } = await createApp();
  await app.listen({ host: '0.0.0.0', port: loadConfig().port }); engine.start();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void app.close().then(() => process.exit(0)); });
}
