import type {FastifyInstance} from 'fastify';
import {BladeClient} from '@blade-hq/agent-client';
import {randomBytes,createHash} from 'node:crypto';
import {ApiError,type Store} from './store.js';
import type {V2Store} from './v2-store.js';
import type {Config} from './config.js';
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
export function registerAuth(app:FastifyInstance,config:Config,store:Store,auth:V2Store){
  const pending=new Map<string,{state:string;expires:number}>();
  const cookie={httpOnly:true,sameSite:'lax' as const,secure:config.publicUrl.startsWith('https:'),path:'/'};
  // Roles come from deployment configuration, including already active logins.
  store.db.prepare("UPDATE users SET role='user'").run();
  for(const id of config.adminUserIds)store.db.prepare("UPDATE users SET role='admin' WHERE id=?").run(id);
  app.post('/api/auth/start',(req,reply)=>{
    if(req.headers.origin!==config.publicUrl)throw new ApiError('请求来源不匹配',403);
    for(const [key,value] of pending)if(value.expires<Date.now())pending.delete(key);
    const state=randomBytes(24).toString('hex'),browser=randomBytes(32).toString('base64url');
    pending.set(hash(browser),{state,expires:Date.now()+300000});
    reply.setCookie('ta_auth',browser,{...cookie,maxAge:300});
    const url=new URL('/api/auth/sdk/authorize',config.baUrl);
    url.searchParams.set('state',state);url.searchParams.set('client_origin',config.publicUrl);
    return {url:url.toString(),state,origin:config.baUrl};
  });
  app.post('/api/auth/complete',async(req,reply)=>{
    if(req.headers.origin!==config.publicUrl)throw new ApiError('请求来源不匹配',403);
    const b=req.body as any,key=hash(req.cookies.ta_auth||''),login=pending.get(key);
    if(!login||login.expires<Date.now()||!b||b.state!==login.state||typeof b.code!=='string'||!b.code||b.code.length>4096)throw new ApiError('登录已过期，请重新登录');
    pending.delete(key);reply.clearCookie('ta_auth',cookie);
    let grant;
    try{
      const client=new BladeClient({baseUrl:config.baUrl,tokenStorage:'memory',fetchImpl:(input,init)=>fetch(input,{...init,signal:AbortSignal.timeout(30000)})});
      grant=await client.auth.exchangeCode({code:b.code,state:login.state,clientOrigin:config.publicUrl});
    }catch{throw new ApiError('登录服务暂不可用，请重新登录',502);}
    if(!grant.user?.id||!grant.access_token)throw new ApiError('登录信息不完整，请重新登录',502);
    const session=auth.tx(()=>{
      const user=store.provisionUser({id:grant.user.id,username:grant.user.display_name||grant.user.username||'用户'},config.adminUserIds.includes(grant.user.id)?'admin':'user',auth.global().defaultLimit);
      // A different user in the same browser must not inherit the previous app session.
      if(req.cookies.ta_session)store.logout(req.cookies.ta_session);
      const previous=auth.db.prepare('SELECT token FROM v2_bindings WHERE owner=? AND url=?').get(user.id,config.baUrl) as {token:string}|undefined;
      const token=previous&&auth.decrypt(previous.token)===grant.access_token?previous.token:auth.encrypt(grant.access_token);
      auth.db.prepare(`INSERT INTO v2_bindings(owner,url,token,ba_user,epoch) VALUES(?,?,?,?,?) ON CONFLICT(owner) DO UPDATE SET url=excluded.url,token=excluded.token,ba_user=excluded.ba_user,epoch=excluded.epoch`)
        .run(user.id,config.baUrl,token,grant.user.id,auth.epoch(user.id));
      return store.createLogin(user.id);
    });
    reply.setCookie('ta_session',session.token,{...cookie,maxAge:30*86400});
    return {record:session.record};
  });
  app.post('/api/auth/logout',(req,reply)=>{
    store.logout(req.cookies.ta_session||'');reply.clearCookie('ta_session',cookie);return {ok:true};
  });
}
