import { registerModPreviews } from './mod-previews.js';
import { registerFrontend } from './frontend.js';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import { fastifyTRPCPlugin, type CreateFastifyContextOptions } from '@trpc/server/adapters/fastify';
import type { TRPCError } from '@trpc/server';
import { resolve } from 'node:path';
import { loadConfig } from './config.js';
import { CardError } from './cards.js';
import { Store } from './store.js';
import { Engine } from './engine.js';
import { context, createRouter } from './router.js';
import { registerAuth } from './auth.js';
import { registerAccounts } from './accounts.js';
import { registerDesktop } from './desktop.js';
import { mimeFor } from './tools.js';
import { registerFilePreviews } from './file-previews.js';
import { registerPush } from './push.js';
import { registerWorkbenchLinks } from './workbench-links-api.js';
import { BaIdentity } from './ba-identity.js';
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
    if (request.url.startsWith('/api/')) {
      reply.header('Cache-Control', 'no-store');
      const owner = store.authenticate(request.cookies.pa_session);
      if (owner) reply.header('X-PA-Account',owner);
      const expected = request.headers['x-pa-account'] ?? (request.query as { account?:string })?.account;
      if (owner && expected && expected !== owner) return reply.code(409).send({error:'账号已切换，请刷新后重试'});
    }
    // 这两个入口由外部系统带 Bearer 调用，没有浏览器 Origin：推送地址和工作台接入。
    const serverToServer = request.url.startsWith('/api/push/') || request.url.startsWith('/api/workbench-links');
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) && !serverToServer && request.headers.origin !== config.publicUrl) return reply.code(403).send({ error: '请求来源不匹配' });
  });
  await registerBrowser(app, engine, config);
  registerAuth(app, config, engine);
  registerAccounts(app, engine);
  registerModPreviews(app, engine);
  registerDesktop(app, config, engine);
  registerPush(app, engine);
  registerWorkbenchLinks(app, engine, new BaIdentity(config));
  registerAndroid(app, config, store);
  registerFilePreviews(app, store);
  registerToolMedia(app, engine);
  app.get('/api/health', () => ({ ok: true }));
  app.post('/api/files', async (request, reply) => {
    const owner = store.authenticate(request.cookies.pa_session); if (!owner) return reply.code(401).send({ error: '请先登录' });
    if (engine.isResetting(owner)) return reply.code(409).send({ error: '助手正在重置，请稍后上传附件' });
    let conversationId: string;
    try { conversationId=store.interactive(owner,(request.query as {conversationId?:string}).conversationId).id; }
    catch { return reply.code(404).send({error:'找不到此对话'}); }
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
  app.get<{ Params: { id: string } }>('/api/cards/:id/export', async (request, reply) => {
    const owner = store.authenticate(request.cookies.pa_session); if (!owner) return reply.code(401).send({ error: '请先登录' });
    try {
      const archive = store.cards.exportZip(owner, request.params.id);
      return reply.type('application/zip').header('Content-Length', archive.data.length).header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(archive.filename)}`).send(archive.data);
    } catch (error) {
      if (error instanceof CardError) return reply.code(error.code === 'NOT_FOUND' ? 404 : error.code === 'FORBIDDEN' ? 403 : 400).send({ error: error.message });
      throw error;
    }
  });
  app.post('/api/cards/import', async (request, reply) => {
    const owner = store.authenticate(request.cookies.pa_session); if (!owner) return reply.code(401).send({ error: '请先登录' });
    const part = await request.file();
    if (!part) return reply.code(400).send({ error: '请选择要导入的卡片压缩包（.zip）' });
    const bytes = await part.toBuffer();
    try {
      return store.cards.importZip(owner, bytes);
    } catch (error) {
      if (error instanceof CardError) return reply.code(error.code === 'NOT_FOUND' ? 404 : error.code === 'FORBIDDEN' ? 403 : 400).send({ error: error.message });
      throw error;
    }
  });
  await app.register(fastifyTRPCPlugin, { prefix: '/api/trpc', trpcOptions: { router: createRouter(engine), createContext: ({ req }: CreateFastifyContextOptions) => context(req, engine), onError: ({ error }: { error: TRPCError }) => { if (error.code === 'INTERNAL_SERVER_ERROR') app.log.error({ message: engine.safeError(error) }, 'API error'); } } });
  await registerFrontend(app, resolve('dist/web'));
  app.addHook('onClose', async () => { await engine.drain(); engine.close(); store.close(); });
  return { app, engine, store };
}
if (!process.argv.includes('--no-listen')) {
  const { app, engine } = await createApp();
  await app.listen({ host: '0.0.0.0', port: loadConfig().port }); engine.start();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void app.close().then(() => process.exit(0)); });
}
