import type { FastifyInstance } from 'fastify';
import { BladeClient } from '@blade-hq/agent-client';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { type Config } from './config.js';
import { hash } from './store.js';
import type { Engine } from './engine.js';

const desktopCallback = z.string().refine(value => {
  try { const url = new URL(value); return Boolean(url.port) && value === `http://127.0.0.1:${url.port}/auth/callback`; }
  catch { return false; }
});
const desktopStart = z.object({ desktop_app: z.literal('pa'), callback_uri: desktopCallback, code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();

export function registerAuth(app: FastifyInstance, config: Config, engine: Engine) {
  const clientOrigin = new URL(config.publicUrl).origin;
  const pending = new Map<string, { state: string; expires: number; desktop?: z.infer<typeof desktopStart> }>();
  const cookie = { httpOnly: true, sameSite: 'lax' as const, secure: config.publicUrl.startsWith('https:'), path: '/' };
  app.get('/api/auth/me', async request => {
    const owner = engine.store.authenticate(request.cookies.pa_session);
    if (!owner) return { user: null };
    return { user: await engine.profiles.refresh(owner) };
  });
  app.post('/api/auth/start', async (request, reply) => {
    const desktop = desktopStart.safeParse(request.body);
    if (!desktop.success && request.body && Object.keys(request.body).length) return reply.code(400).send({ error: '登录请求无效' });
    for (const [key, value] of pending) if (value.expires < Date.now()) pending.delete(key);
    const state = randomBytes(24).toString('hex'); const browser = randomBytes(32).toString('base64url');
    pending.set(hash(browser), { state, expires: Date.now() + 300000, ...(desktop.success ? { desktop: desktop.data } : {}) });
    reply.setCookie('pa_auth', browser, { ...cookie, maxAge: 300 });
    const url = new URL('/api/auth/sdk/authorize', config.baUrl);
    url.searchParams.set('client_origin', clientOrigin); url.searchParams.set('state', state);
    if (desktop.success) for (const [key, value] of Object.entries(desktop.data)) url.searchParams.set(key, value);
    return { url: url.toString(), state, origin: config.baUrl };
  });
  app.post('/api/auth/complete', async (request, reply) => {
    const parsed = z.object({ desktop_app: z.literal('pa').optional(), callback_uri: desktopCallback.optional(), code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/).optional(), state: z.string().max(200), code: z.string().min(1).max(4096) }).safeParse(request.body);
    const key = request.cookies.pa_auth ? hash(request.cookies.pa_auth) : '';
    const login = pending.get(key);
    if (!parsed.success || !login || login.state !== parsed.data.state || login.expires < Date.now()) return reply.code(400).send({ error: '登录已过期，请重新登录' });
    if (login.desktop
      ? parsed.data.desktop_app !== 'pa' || parsed.data.callback_uri !== login.desktop.callback_uri || !parsed.data.code_verifier
      : parsed.data.desktop_app !== undefined || parsed.data.callback_uri !== undefined) return reply.code(400).send({ error: '登录请求不匹配，请重新登录' });
    pending.delete(key); reply.clearCookie('pa_auth', cookie);
    const client = new BladeClient({ baseUrl: config.baUrl, tokenStorage: 'memory' });
    try {
      const granted = await client.auth.exchangeCode({ code: parsed.data.code, state: login.state, clientOrigin, ...(login.desktop ? { codeVerifier: parsed.data.code_verifier, desktopApp: "pa" as const, callbackUri: login.desktop.callback_uri } : parsed.data.code_verifier ? { codeVerifier: parsed.data.code_verifier, androidApp: "pa" as const } : {}) });
      if (!granted.access_token.startsWith('ba-purpose-v1.backend.')) throw new Error('请使用本人网页登录，沙盒凭证不能建立个人助手登录');
      engine.store.saveUser({ id: granted.user.id, name: granted.user.display_name || granted.user.username, avatar: granted.user.avatar_url }, granted.access_token);
      engine.blade.updateToken(granted.user.id);
      await engine.profiles.refresh(granted.user.id);
      reply.setCookie('pa_session', engine.store.login(granted.user.id, granted.user.id, true), { ...cookie, maxAge: 30 * 86400 });
      engine.store.main(granted.user.id); engine.store.ensureDefaultPushToken(granted.user.id); engine.wake(); return { ok: true };
    } catch (error) { return reply.code(502).send({ error: engine.safeError(error) }); }
  });
  app.post('/api/auth/logout', async (request, reply) => {
    if (request.cookies.pa_session) engine.store.run('DELETE FROM logins WHERE id=?', hash(request.cookies.pa_session));
    reply.clearCookie('pa_session', cookie); return { ok: true };
  });
}
