import type { FastifyInstance } from 'fastify';
import type { Engine } from './engine.js';

export function registerToolMedia(app: FastifyInstance, engine: Engine) {
  app.get<{ Params: { sessionId: string; assetId: string } }>('/api/tool-media/:sessionId/:assetId', async (request, reply) => {
    const owner = engine.store.authenticate(request.cookies.pa_session);
    if (!owner) return reply.code(401).send({ error: '请先登录' });
    const { sessionId, assetId } = request.params;
    const conversation = engine.store.get('SELECT id FROM conversations WHERE owner=? AND ba_id=?', owner, sessionId);
    if (!conversation || !/^[a-f0-9]{64}$/.test(assetId)) return reply.code(404).send({ error: '图片不存在' });
    try {
      const image = await engine.blade.client(owner).sessions.fetchImage(sessionId, assetId, false);
      if (!image.type.startsWith('image/')) return reply.code(415).send({ error: '此内容不是图片' });
      return reply.type(image.type).header('Cache-Control', 'no-store').header('Content-Security-Policy', "sandbox; default-src 'none'").send(Buffer.from(await image.arrayBuffer()));
    } catch { return reply.code(502).send({ error: '图片暂时无法加载' }); }
  });
}
