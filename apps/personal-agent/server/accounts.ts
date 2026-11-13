import type { FastifyInstance } from 'fastify';
import { BladeApiError, BladeClient } from '@blade-hq/agent-client';
import { z } from 'zod';
import type { Engine } from './engine.js';
import { hash } from './store.js';

/** Login actor and execution owner are different identities after a switch.
 * OAuth checks the immutable parent relation before issuing any child token.
 * Only this server sees those tokens; ordinary PA routes keep using owner.
 */
export function registerAccounts(app: FastifyInstance, engine: Engine) {
  const cookieOptions = { httpOnly: true, sameSite: 'lax' as const, secure: engine.config.publicUrl.startsWith('https:'), path: '/', maxAge: 30*86400 };
  app.get('/api/accounts', async (request,reply) => {
    const cookie = request.cookies.pa_session;
    const parent = engine.store.loginActor(cookie);
    const owner = engine.store.authenticate(cookie);
    if (!parent || !owner) return reply.code(401).send({ error:'请先登录' });
    let stage: 'ba'|'local' = 'ba';
    let step: 'fetch'|'selection'|'profile' = 'fetch';
    try {
      const response = await engine.blade.client(parent).auth.subaccounts();
      stage = 'local';
      const { items } = response;
      step = 'selection';
      const selected = engine.store.get<{oauth_id:string}>('SELECT oauth_id FROM subaccounts WHERE parent=? AND account_id=?',parent,owner)?.oauth_id ?? null;
      step = 'profile';
      return { main:engine.store.profile(parent), accounts:items, selectedId:selected };
    } catch (error) {
      // Log only diagnostic metadata, never the SDK error/response, headers or tokens.
      request.log.error({ stage, step, errorName:error instanceof Error ? error.name : typeof error,
        ...(error instanceof BladeApiError ? {upstreamStatus:error.status} : {}),
      }, 'account list failed');
      return reply.code(stage === 'ba' ? 502 : 500).send({error:stage === 'ba' ? '账号服务暂时不可用，请稍后重试' : '子账号资料暂时无法读取，请重试'});
    }
  });
  app.post('/api/accounts', async (request,reply) => {
    const parent = engine.store.loginActor(request.cookies.pa_session);
    if (!parent) return reply.code(401).send({ error:'请先登录' });
    const input = z.object({ name:z.string().trim().min(1).max(80), requestId:z.uuid() }).strict().safeParse(request.body);
    if (!input.success) return reply.code(400).send({error:'请填写账号名称'});
    try { return await engine.blade.client(parent).auth.createSubaccount(input.data.name,input.data.requestId); }
    catch { return reply.code(502).send({error:'子账号创建未完成，请重试'}); }
  });
  app.post('/api/accounts/switch', async (request,reply) => {
    const cookie = request.cookies.pa_session;
    const parent = engine.store.loginActor(cookie);
    if (!parent) return reply.code(401).send({ error:'请先登录' });
    const input = z.object({ id:z.string().min(1).max(128).nullable() }).strict().safeParse(request.body);
    if (!input.success) return reply.code(400).send({error:'账号选择无效'});
    try {
      let owner = parent;
      if (input.data.id) {
        const granted = await engine.blade.client(parent).auth.subaccountCredential(input.data.id);
        const client = new BladeClient({baseUrl:engine.config.baUrl,token:granted.access_token,tokenStorage:'memory'});
        try {
          const identity = await client.auth.getMe();
          // OAuth subject and BA's local user ID are separate namespaces.
          owner = identity.id;
          if (owner === parent) throw new Error('账号身份不匹配');
          engine.store.saveUser({id:owner,name:identity.display_name || granted.account.name,avatar:identity.avatar_url},granted.access_token);
          engine.store.run('INSERT INTO subaccounts(parent,oauth_id,account_id) VALUES(?,?,?) ON CONFLICT(parent,oauth_id) DO UPDATE SET account_id=excluded.account_id',parent,input.data.id,owner);
          engine.blade.updateToken(owner);
        } finally { client.hub.disposeAll(); client.socket().disconnect(); }
      } else {
        // Returning to the main account still verifies the current credential.
        await engine.blade.client(parent).auth.getMe();
      }
      if (engine.store.loginActor(cookie) !== parent) return reply.code(401).send({error:'登录已过期，请重新登录'});
      engine.store.main(owner);
      engine.store.ensureDefaultPushToken(owner);
      const next = engine.store.transaction(() => {
        const next = engine.store.login(owner,parent,engine.store.loginVerified(cookie));
        engine.store.run('DELETE FROM logins WHERE id=?',hash(cookie!));
        return next;
      });
      reply.setCookie('pa_session',next,cookieOptions);
      engine.wake();
      return {ok:true};
    } catch { return reply.code(502).send({error:'账号切换未完成，请重试；当前账号未改变'}); }
  });
}
