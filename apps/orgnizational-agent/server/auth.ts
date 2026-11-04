import type { FastifyInstance } from 'fastify';
import { BladeClient } from '@blade-hq/agent-client';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { hash } from './hash.js';
import type { Config } from './config.js';
import type { Store } from './store.js';
import { scheduleBackup, backupDirFor } from './backup.js';

/**
 * BA OAuth 登录。
 *
 * 流程与 PA / blade-one 相同：浏览器打开 BA 授权页拿一次性 code，本服务用
 * code 换 PAT，再调 `auth.getMe()` 取用户资料与 `is_admin`。PAT 不进浏览器。
 */
function allowedClientOrigins(config: Config): Set<string> {
  const publicUrl = new URL(config.publicUrl);
  const origins = new Set<string>([publicUrl.origin]);
  // 开发时 localhost 与 127.0.0.1 都可能被打开，二者是同机不同源。
  if (publicUrl.hostname === '127.0.0.1') origins.add(`${publicUrl.protocol}//localhost:${publicUrl.port || '80'}`);
  if (publicUrl.hostname === 'localhost') origins.add(`${publicUrl.protocol}//127.0.0.1:${publicUrl.port || '80'}`);
  for (const item of (process.env.OA_ALLOWED_ORIGINS ?? '').split(',')) {
    const value = item.trim();
    if (value) origins.add(new URL(value).origin);
  }
  return origins;
}

/** 用浏览器实际所在的源签发授权；不在白名单时返回 null。 */
function requestClientOrigin(request: { headers: Record<string, unknown> }, config: Config): string | null {
  const raw = typeof request.headers.origin === 'string' ? request.headers.origin : '';
  if (!raw) return new URL(config.publicUrl).origin;
  try {
    const origin = new URL(raw).origin;
    return allowedClientOrigins(config).has(origin) ? origin : null;
  } catch {
    return null;
  }
}

export function registerAuth(app: FastifyInstance, config: Config, store: Store, onAdminLogin?: (memberId: string) => void) {
  const pending = new Map<string, { state: string; expires: number; clientOrigin: string }>();
  const cookie = { httpOnly: true, sameSite: 'lax' as const, secure: config.publicUrl.startsWith('https:'), path: '/' };

  app.get('/api/auth/me', async request => {
    const memberId = store.authenticate(request.cookies.oa_session);
    const member = memberId ? store.member(memberId) : undefined;
    return { user: member ?? null };
  });

  app.post('/api/auth/start', async (request, reply) => {
    const clientOrigin = requestClientOrigin(request, config);
    if (!clientOrigin) return reply.code(403).send({ error: '当前页面地址不在允许的登录来源里，请用部署地址打开。' });
    for (const [key, value] of pending) if (value.expires < Date.now()) pending.delete(key);
    const state = randomBytes(24).toString('hex');
    const browser = randomBytes(32).toString('base64url');
    pending.set(hash(browser), { state, expires: Date.now() + 300_000, clientOrigin });
    reply.setCookie('oa_auth', browser, { ...cookie, maxAge: 300 });
    const url = new URL('/api/auth/sdk/authorize', config.baUrl);
    url.searchParams.set('client_origin', clientOrigin);
    url.searchParams.set('state', state);
    return { url: url.toString(), state, origin: config.baUrl };
  });

  app.post('/api/auth/complete', async (request, reply) => {
    const parsed = z.object({
      code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/).optional(),
      state: z.string().max(200),
      code: z.string().min(1).max(4096),
    }).safeParse(request.body);
    const key = request.cookies.oa_auth ? hash(request.cookies.oa_auth) : '';
    const login = pending.get(key);
    if (!parsed.success || !login || login.state !== parsed.data.state || login.expires < Date.now()) {
      return reply.code(400).send({ error: '登录已过期，请重新登录' });
    }
    pending.delete(key);
    reply.clearCookie('oa_auth', cookie);

    const client = new BladeClient({ baseUrl: config.baUrl, tokenStorage: 'memory' });
    try {
      const granted = await client.auth.exchangeCode({
        code: parsed.data.code,
        state: login.state,
        clientOrigin: login.clientOrigin,
        ...(parsed.data.code_verifier ? { codeVerifier: parsed.data.code_verifier } : {}),
      });
      client.setToken(granted.access_token);
      const me = await client.auth.getMe();
      const member = store.upsertMember({
        id: me.id,
        username: me.username,
        display_name: me.display_name || me.username,
        avatar_url: me.avatar_url ?? null,
        is_admin: Boolean(me.is_admin),
      }, granted.access_token);
      if (member.is_admin) onAdminLogin?.(member.id);
      const session = store.login(member.id);
      scheduleBackup(store, config.dataDir, backupDirFor(config.dataDir));
      reply.setCookie('oa_session', session, { ...cookie, maxAge: 30 * 86400 });
      return { user: member };
    } catch (error) {
      request.log.error({ message: error instanceof Error ? error.message : String(error) }, 'login failed');
      return reply.code(502).send({ error: '登录没有完成，请重试。' });
    }
  });

  app.post('/api/auth/logout', async (request, reply) => {
    store.logout(request.cookies.oa_session);
    reply.clearCookie('oa_session', cookie);
    return { ok: true };
  });
}
