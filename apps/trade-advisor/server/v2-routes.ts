import type {FastifyInstance} from 'fastify';
import {BladeClient} from '@blade-hq/agent-client';
import {randomBytes} from 'node:crypto';
import {ApiError,type Store} from './store.js';
import {V2Store} from './v2-store.js';
import {runSummary} from './v2-view.js';
import {BACKTEST_CAPABILITIES} from '../shared/backtest.js';
import {CreationChats} from './v2-creation-chat.js';
/** Authentication/configuration and read-only V2 archive. New work belongs to /api/workspace. */
export function registerV2(app:FastifyInstance,legacy:Store,directory:string,tokenOf:(req:any)=>string){
const store=new V2Store(legacy,directory),chats=new CreationChats(store);
// Retire pending V2 work once, preserving records and refunding reserved recommendation quota.
for(const row of store.db.prepare("SELECT id FROM v2_jobs WHERE status IN ('queued','running')").all() as {id:string}[])store.finish(row.id,'canceled',null,'旧版执行已归档，请在新版工作台重新确认运行');
const actor=(req:any)=>legacy.authenticate(tokenOf(req));
const admin=(req:any)=>{const user=actor(req);if(user.role!=='admin')throw new ApiError('仅管理员可操作',403);return user;};
const pending=new Map<string,{owner:string;state:string;url:string;origin:string;expires:number;epoch:string}>();
async function model(owner:string,value?:string){const c=client(owner);const catalog=await c.models.list();const id=value||store.settings(owner).model||store.global().defaultModel||catalog.default;if(!catalog.models.some(m=>m.id===id)||catalog.unavailableModelIds?.includes(id)||catalog.unavailableProviderIds?.includes(id.split('::')[0]))throw new ApiError('当前授权账号无法使用所选模型');return id;}
app.get('/api/settings',req=>{const u=actor(req);let connected=false;try{store.binding(u.id);connected=true;}catch{}return {user:store.settings(u.id),defaultModel:store.global().defaultModel||null,system:u.role==='admin'?store.global():undefined,ba:{connected,url:connected?store.binding(u.id).url:store.settings(u.id).baUrl||store.global().baUrl},quota:store.quota(u.id)};});
app.post('/api/settings/password',async(req,reply)=>{const u=actor(req),b=req.body as any;const result=await legacy.changePassword(u,b.current,b.password);reply.clearCookie('ta_session',{path:'/'});return result;});
app.patch('/api/settings',req=>{const u=actor(req),b=req.body as any,current=store.settings(u.id);const next={...current};if(typeof b.displayName==='string')next.displayName=b.displayName.slice(0,40);if(typeof b.model==='string')next.model=b.model;if(typeof b.notify==='boolean')next.notify=b.notify;
    if(b.baUrl!==undefined){
      const url=new URL(b.baUrl);
      if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw new ApiError('请输入BA根地址');
      const binding=store.db.prepare('SELECT url FROM v2_bindings WHERE owner=?').get(u.id) as any;
      const activeUrl=binding?.url||current.baUrl||store.global().baUrl;
      next.baUrl=url.origin;
      if(next.baUrl!==activeUrl)store.db.prepare('DELETE FROM v2_bindings WHERE owner=?').run(u.id);
    }
    return store.putSettings(u.id,next);});
app.patch('/api/settings/system',async req=>{const u=admin(req);const b=req.body as any,next=store.global();for(const [k,min,max] of [['concurrency',1,10],['timeout',30,86400],['defaultLimit',0,10000]] as const){if(b[k]!==undefined){if(!Number.isInteger(b[k])||b[k]<min||b[k]>max)throw new ApiError('系统配置超出允许范围');next[k]=b[k];}}if(b.defaultModel!==undefined){if(typeof b.defaultModel!=='string')throw new ApiError('默认模型无效');next.defaultModel=b.defaultModel?await model(u.id,b.defaultModel):'';}return store.putSettings('@system',next);});
app.get('/api/integrations/ba/models',async req=>{const u=actor(req);return client(u.id).models.list();});
app.post('/api/integrations/ba/start',(req,reply)=>{
    const u=actor(req),state=randomBytes(24).toString('hex'),nonce=randomBytes(32).toString('base64url'),url=store.settings(u.id).baUrl||store.global().baUrl,origin=store.global().publicUrl;
    pending.set(nonce,{owner:u.id,state,url,origin,expires:Date.now()+300000,epoch:store.epoch(u.id)});reply.setCookie('ta_ba_auth',nonce,{httpOnly:true,sameSite:'lax',path:'/',secure:origin.startsWith('https:'),maxAge:300});const authorize=new URL('/api/auth/sdk/authorize',url);authorize.searchParams.set('state',state);authorize.searchParams.set('client_origin',origin);return {url:authorize.toString(),state,origin:new URL(url).origin};
  });
app.post('/api/integrations/ba/complete',async(req,reply)=>{
    const u=actor(req),b=req.body as any,p=pending.get((req.cookies as any).ta_ba_auth);if(!p||p.owner!==u.id||p.state!==b.state||p.expires<Date.now()||p.epoch!==store.epoch(u.id)||p.url!==(store.settings(u.id).baUrl||store.global().baUrl)||typeof b.code!=='string')throw new ApiError('授权请求已过期');pending.delete((req.cookies as any).ta_ba_auth);reply.clearCookie('ta_ba_auth',{path:'/'});
    try{const c=new BladeClient({baseUrl:p.url,tokenStorage:'memory'});const grant=await c.auth.exchangeCode({code:b.code,state:p.state,clientOrigin:p.origin});if(store.epoch(u.id)!==p.epoch)throw new ApiError('账号已变化，请重新授权');store.actor(u.id);if(store.db.prepare('SELECT 1 FROM v2_bindings WHERE url=? AND ba_user=? AND owner<>?').get(p.url,grant.user.id,u.id))throw new ApiError('该 BA 账号已绑定另一应用用户，请使用各自的 BA 账号',409);store.db.prepare('INSERT INTO v2_bindings(owner,url,token,ba_user,epoch) VALUES(?,?,?,?,?) ON CONFLICT(owner) DO UPDATE SET url=excluded.url,token=excluded.token,ba_user=excluded.ba_user,epoch=excluded.epoch,workspace=NULL').run(u.id,p.url,store.encrypt(grant.access_token),grant.user.id,p.epoch);return {connected:true};}catch(error){if(error instanceof ApiError)throw error;throw new ApiError('BA授权交换失败，请重新连接并检查应用入口',502);}
  });
app.delete('/api/integrations/ba',async req=>{const u=actor(req);store.db.prepare('DELETE FROM v2_bindings WHERE owner=?').run(u.id);return {connected:false};});
app.get('/api/strategies',req=>store.strategies(actor(req).id));
app.get('/api/strategies/drafts',req=>{const u=actor(req);return store.db.prepare('SELECT id FROM v2_drafts WHERE owner=? ORDER BY updated DESC').all(u.id).map((row:any)=>store.draft(u.id,row.id));});
app.get('/api/strategies/versions/:id',req=>store.version(actor(req).id,(req.params as any).id));
app.get('/api/strategies/drafts/:id',req=>store.draft(actor(req).id,(req.params as any).id));
app.get('/api/creation-chats',req=>chats.list(actor(req).id));
app.get('/api/creation-chats/:id',req=>chats.view(actor(req).id,(req.params as any).id));
app.get('/api/runs',req=>{const jobs=store.jobs(actor(req).id,(req.query as any).kind);return (req.query as any).view==='summary'?jobs.map(runSummary):jobs;});
app.get('/api/runs/:id',req=>{const job=store.requireJob(actor(req).id,(req.params as any).id);return (req.query as any).view==='summary'?runSummary(job):job;});
app.get('/api/runs/:id/events',req=>store.events(actor(req).id,(req.params as any).id,Math.max(0,Number((req.query as any).after)||0)));
app.get('/api/runs/:id/questions',req=>{const u=actor(req),id=(req.params as any).id;store.requireJob(u.id,id);return store.db.prepare('SELECT tool_id,body FROM v2_questions WHERE job_id=? AND answered=0').all(id).map((row:any)=>({id:row.tool_id,...JSON.parse(row.body)}));});
app.get('/api/backtests/capabilities',req=>{actor(req);return BACKTEST_CAPABILITIES;});
app.get('/api/backtests/data',async req=>{admin(req);const r=await fetch('http://127.0.0.1:8767/api/gap-up/v2/history/status',{headers:{Authorization:`Bearer ${tokenOf(req)}`},signal:AbortSignal.timeout(10000)});if(!r.ok)throw new ApiError('历史数据状态暂不可用',503);return r.json();});
app.get('/api/reviews/analyses',req=>{const jobs=store.jobs(actor(req).id,'review_analysis');return (req.query as any).view==='summary'?jobs.map(runSummary):jobs;});
for(const [path,kind] of [['/api/backtests','backtest'],['/api/reviews','review']] as const)app.get(path,req=>{const jobs=store.jobs(actor(req).id,kind);return (req.query as any).view==='summary'?jobs.map(runSummary):jobs;});
app.get('/api/subscriptions',req=>{const u=actor(req);return {subscriptions:store.subscriptions(u.id),ticks:store.db.prepare('SELECT t.* FROM v2_ticks t JOIN v2_subscriptions s ON s.id=t.subscription_id WHERE s.owner=? ORDER BY day DESC LIMIT 100').all(u.id),delivery:store.db.prepare('SELECT * FROM v2_delivery WHERE owner=?').all(u.id)};});
app.get('/api/notifications',req=>store.db.prepare('SELECT * FROM v2_notifications WHERE owner=? ORDER BY created DESC LIMIT 150').all(actor(req).id));
app.get('/api/quota',req=>store.quota(actor(req).id));
app.get('/api/integrations/tdx/probes',req=>{const u=admin(req);return store.jobs(u.id,'probe');});
app.get('/api/quota/usage',req=>{admin(req);const users=legacy.list(actor(req),'users');return {date:new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'}),users:Object.fromEntries(users.map(u=>[u.id,store.quota(u.id,true)]))};});
function client(owner:string){const b=store.binding(owner);return new BladeClient({baseUrl:b.url,token:store.decrypt(b.token),tokenStorage:'memory',fetchImpl:(input,init)=>fetch(input,{...init,signal:init?.signal?AbortSignal.any([init.signal,AbortSignal.timeout(30000)]):AbortSignal.timeout(30000)})});}
const retired:[string,string][]=[["POST","/api/strategies/drafts"],["PATCH","/api/strategies/drafts/:id"],["POST","/api/strategies/versions/:id/copy"],["POST","/api/strategies/drafts/:id/publish"],["POST","/api/creation-chats"],["POST","/api/creation-chats/:id/messages"],["POST","/api/strategies/generate"],["POST","/api/strategies/validate"],["POST","/api/runs/:id/answer"],["POST","/api/runs"],["POST","/api/runs/:id/cancel"],["POST","/api/runs/:id/retry"],["POST","/api/backtests/data-check"],["POST","/api/backtests/snapshot"],["POST","/api/reviews/analyze"],["POST","/api/backtests"],["POST","/api/reviews"],["POST","/api/subscriptions"],["PATCH","/api/subscriptions/:id"],["POST","/api/notifications/retry/:id"],["PATCH","/api/notifications/:id"],["POST","/api/integrations/tdx/probes"],["GET","/api/mcp"],["POST","/api/mcp"],["DELETE","/api/mcp"]];
for(const [method,url] of retired)app.route({method:method as 'POST',url,handler:(req,reply)=>{if(url!=='/api/mcp')actor(req);return reply.code(410).send({error:'旧版业务已归档，请使用新版策略工作台',replacement:'/api/workspace'});}});
return {store};
}
