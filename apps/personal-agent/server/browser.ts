import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import websocket from '@fastify/websocket';
import WebSocket from 'ws';
import type { Engine } from './engine.js';
import type { Config } from './config.js';
import { getBrowserCapability, isBrowserDisabledError } from '@blade-hq/agent-client';
import { cleanupExpiredAuthorizations } from './connector-authorization.js';

/** PA identities are resolved here; clients never supply a BA session or receive its token. */
export async function registerBrowser(app: FastifyInstance, engine: Engine, config: Config) {
  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } });
  const owned = (request: FastifyRequest<{ Params: { conversationId: string } }>) => {
    const owner = engine.store.authenticate(request.cookies.pa_session);
    const id = request.params.conversationId;
    const conversation = engine.store.conversation(id);
    if (owner && conversation?.owner === owner && conversation.ba_id) return conversation;
    return owner ? engine.store.get<{ id: string; owner: string; ba_id: string }>('SELECT id,owner,ba_id FROM connector_authorizations WHERE id=? AND owner=? AND expires>?', id, owner, Date.now()) ?? null : null;
  };
  const authorize = async (request: FastifyRequest<{ Params: { conversationId: string } }>, reply: FastifyReply) => {
    if (!engine.store.authenticate(request.cookies.pa_session)) return reply.code(401).send({ error: '请先登录' });
    if (!owned(request)) return reply.code(404).send({ error: '网页不存在' });
    if (request.headers.upgrade && request.headers.origin !== config.publicUrl) return reply.code(403).send({ error: '请求来源不匹配' });
  };
  let pendingCleanup: Promise<void> | undefined;
  const cleanup = setInterval(() => {
    pendingCleanup ??= cleanupExpiredAuthorizations(engine).catch(() => undefined).finally(() => { pendingCleanup = undefined; });
  }, 60_000); cleanup.unref();
  const scans = new Map<string, Promise<boolean>>();
  const shutdown = new AbortController();
  app.addHook('preClose', async () => {
    clearInterval(cleanup);
    shutdown.abort();
  });
  app.addHook('onClose', async () => { await Promise.all([pendingCleanup, ...scans.values()]); });
  // Probe only while PA is open. Cache only successfully created cards: browser
  // readiness is independent of a turn ending, debug revisions, or transient errors.
  app.get('/api/browser/cards', async (request, reply) => {
    const owner = engine.store.authenticate(request.cookies.pa_session);
    if (!owner) return reply.code(401).send({ error: '请先登录' });
    if (shutdown.signal.aborted) return { changed: false };
    let scan = scans.get(owner);
    if (!scan) {
      scan = (async () => {
        let changed = false;
        const rows = engine.store.browserCandidates(owner);
        // Bound network concurrency; each user's pages remain isolated by the BA session.
        let index = 0;
        await Promise.all(Array.from({ length: Math.min(4, rows.length) }, async () => {
          while (index < rows.length && !shutdown.signal.aborted) {
            const c = rows[index++];
            try {
              const client = engine.blade.client(owner);
              const base = `/api/sessions/${encodeURIComponent(c.ba_id!)}/browser`;
              const capabilitySignal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(5000)]);
              if (!(await getBrowserCapability(client, c.ba_id!, capabilitySignal)).enabled) continue;
              capabilitySignal.throwIfAborted();
              // Tabs is the healing route for a dormant browser; health alone cannot revive it.
              const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(5000)]);
              const response = await client.fetch('GET', `${base}/tabs`, { signal });
              const payload = await response.json() as { data?: { id: string; title: string; url: string }[] };
              const tab = payload.data?.find(t => /^https?:/.test(t.url) && !/^http:\/\/(?:127\.0\.0\.1|localhost):9223\/home(?:[/?#]|$)/.test(t.url));
              const current = engine.store.conversation(c.id);
              if (signal.aborted || !tab || current?.owner !== owner || current.ba_id !== c.ba_id) continue;
              const existing = engine.store.get('SELECT 1 FROM browser_cards WHERE conversation_id=?', c.id);
              if (existing) continue;
              engine.store.transaction(() => {
                const messageId = engine.store.insertMessage(owner, 'assistant', '', [], { source: c.role==='assistant'?c.id:`browser:${c.id}`, dedupe: 'browser-card' });
                engine.store.run('INSERT INTO browser_cards(conversation_id,message_id,tab_id,title,host) VALUES(?,?,?,?,?)', c.id, messageId, tab.id, c.title, new URL(tab.url).hostname);
                engine.store.event(owner);
              });
              changed = true;
            } catch { /* Retry unavailable sessions later; never expose remote error bodies. */ }
          }
        }));
        return changed;
      })().finally(() => scans.delete(owner));
      scans.set(owner, scan);
    }
    return { changed: await scan };
  });
  app.get<{ Params: { conversationId: string } }>('/api/browser/:conversationId/preview', { preValidation: authorize }, async (request, reply) => {
    const c = owned(request)!;
    const card = engine.store.get<{ preview: Uint8Array | null; preview_status: string | null; preview_revision: number; tab_id: string }>('SELECT preview,preview_status,preview_revision,tab_id FROM browser_cards WHERE conversation_id=?', c.id);
    if (!card) return reply.code(404).send({ error: '网页预览尚未准备好' });
    const status = engine.store.conversation(c.id)!.status;
    if (card.preview && card.preview_status === status) return reply.type('image/jpeg').send(Buffer.from(card.preview));
    try {
      const client = engine.blade.client(c.owner);
      if (!(await getBrowserCapability(client, c.ba_id!)).enabled) return reply.code(403).send({ error: '浏览器已禁用，请联系管理员开启', code: 'BROWSER_DISABLED', retryable: false });
      const url = client.buildAuthedUrl(`/api/sessions/${encodeURIComponent(c.ba_id!)}/browser/stream?control=0&q=55&target=${encodeURIComponent(card.tab_id)}`);
      const frame = await firstBrowserFrame(url);
      engine.store.db.prepare('UPDATE browser_cards SET preview=?,preview_status=? WHERE conversation_id=? AND preview_revision=? AND EXISTS(SELECT 1 FROM conversations WHERE id=? AND status=?)').run(frame, status, c.id, card.preview_revision, c.id, status);
      return reply.type('image/jpeg').send(frame);
    } catch {
      if (card.preview) return reply.type('image/jpeg').send(Buffer.from(card.preview));
      return reply.code(502).send({ error: '网页画面暂未准备好，请打开预览重试' });
    }
  });
  app.get<{ Params: { conversationId: string }; Querystring: { target?: string } }>('/api/browser/:conversationId/stream', { websocket: true, preValidation: authorize }, async (socket, request) => {
    const conversation = owned(request)!;
    try { const policy = await getBrowserCapability(engine.blade.client(conversation.owner), conversation.ba_id!); if (!policy.enabled) { socket.send(JSON.stringify({ type: 'error', code: 'BROWSER_DISABLED' })); socket.close(1008, 'BROWSER_DISABLED'); return; } } catch { socket.close(1011, '浏览器能力信息暂不可用'); return; }
    const query = new URLSearchParams({ control: '1', auto: '1' });
    if (request.query.target) query.set('target', request.query.target);
    const url = engine.blade.client(conversation.owner).buildAuthedUrl(`/api/sessions/${encodeURIComponent(conversation.ba_id!)}/browser/stream?${query}`);
    const upstream = new WebSocket(url.replace(/^http/, 'ws'), { handshakeTimeout: 20000, maxPayload: 16 * 1024 * 1024 });
    // Attach synchronously. Input begins only after the upstream-ready signal.
    // Explicit types: importing `ws` directly pulls in @types/ws's ESM declarations,
    // whose global `WebSocket` namespace overlaps @fastify/websocket's, so the handler
    // params no longer infer here.
    socket.on('message', (data: WebSocket.RawData, binary: boolean) => { if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary }); });
    upstream.on('open', () => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'pa:ready' })); else upstream.close(); });
    upstream.on('message', (data, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > 16 * 1024 * 1024) { socket.close(1013, '连接较慢，请重新连接'); upstream.close(); return; }
      socket.send(data, { binary });
    });
    const failed = async () => {
      if (socket.readyState !== WebSocket.OPEN) return;
      try {
        if (!(await getBrowserCapability(engine.blade.client(conversation.owner), conversation.ba_id!)).enabled) {
          if (socket.readyState === WebSocket.OPEN) { socket.send(JSON.stringify({ type: 'error', code: 'BROWSER_DISABLED', msg: '浏览器已禁用，请联系管理员开启。' })); socket.close(1008, 'BROWSER_DISABLED'); }
          return;
        }
      } catch { /* Keep policy lookup failures separate from an explicit denial. */ }
      if (socket.readyState === WebSocket.OPEN) socket.close(1011, '浏览器暂时未连接，请重试');
    };
    upstream.on('error', failed); // Never log the upstream URL: it contains a server-held token.
    upstream.on('close', () => { void failed(); });
    socket.on('error', () => upstream.close());
    socket.on('close', () => { if (upstream.readyState === WebSocket.CONNECTING) upstream.terminate(); else upstream.close(); });
  });
  app.route<{ Params: { conversationId: string; '*': string } }>({
    method: ['GET', 'POST'], url: '/api/browser/:conversationId/*', preValidation: authorize,
    handler: async (request, reply) => {
      const suffix = request.params['*'];
      const allowed = request.method === 'GET' ? /^(capability|health|tabs)$/ : /^(wake|manual-control\/(start|stop)|tabs\/[a-zA-Z0-9_-]+\/(activate|navigate|reload|back|forward))$/;
      if (!allowed.test(suffix)) return reply.code(404).send({ error: '网页操作不存在' });
      const conversation = owned(request)!;
      const query = new URL(request.url, 'http://pa.local').searchParams;
      const forwarded = new URLSearchParams();
      if (suffix.startsWith('manual-control/')) {
        const controller = query.get('controller');
        if (!controller || !/^[a-zA-Z0-9_-]{1,100}$/.test(controller)) return reply.code(400).send({ error: '缺少操作标识' });
        forwarded.set('controller', controller);
      }
      const path = `/api/sessions/${encodeURIComponent(conversation.ba_id!)}/browser/${suffix}${forwarded.size ? `?${forwarded}` : ''}`;
      try {
        const client = engine.blade.client(conversation.owner);
        if (suffix !== 'capability' && !(await getBrowserCapability(client, conversation.ba_id!)).enabled) return reply.code(403).send({ error: '浏览器已禁用，请联系管理员开启。', code: 'BROWSER_DISABLED', retryable: false });
        const response = await client.fetch(request.method, path, request.method === 'POST' ? { body: JSON.stringify(request.body ?? {}), headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(suffix === 'wake' ? 90000 : 15000) } : { signal: AbortSignal.timeout(15000) });
        if (!response.ok) return reply.code(response.status).send({ error: '网页暂时无法连接，请重试' });
        if (response.status === 204) return reply.code(204).send();
        return reply.type('application/json').send(await response.text());
      } catch (error) {
        if (isBrowserDisabledError(error)) return reply.code(403).send({ error: '浏览器已禁用，请联系管理员开启。', code: 'BROWSER_DISABLED', retryable: false });
        return reply.code(502).send({ error: '网页暂时无法连接，请重试' });
      }
    },
  });
}

/** Capture on status changes; history otherwise reuses its frame without a live control stream. */
function firstBrowserFrame(url: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url.replace(/^http/, 'ws'), { handshakeTimeout: 15000, maxPayload: 16 * 1024 * 1024 });
    const timer = setTimeout(() => { reject(new Error('preview timeout')); socket.terminate(); }, 20000);
    socket.on('error', () => { clearTimeout(timer); reject(new Error('preview unavailable')); });
    socket.on('close', () => { clearTimeout(timer); reject(new Error('preview closed')); });
    socket.on('message', (data, binary) => {
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (!binary || bytes.length < 8 || bytes[6] !== 0xff || bytes[7] !== 0xd8) return;
      clearTimeout(timer); resolve(bytes.subarray(6)); socket.close();
    });
  });
}
