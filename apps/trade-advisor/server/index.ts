import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ApiError, Store } from './store.js';
import { registerV2 } from './v2-routes.js';
import {registerMarket} from './app/market.js';
import {registerStrategies} from './app/strategies.js';
import {registerResearch,registerResearchExecution} from './app/research.js';
import {ResearchRuntime} from './ba/runtime.js';
import type {BladeClient} from '@blade-hq/agent-client';
import {ResearchFollowups} from './research/followups.js';
import {domainTools} from './app/domain-tools.js';
import {EvaluationService} from './evaluation/service.js';
import {registerEvaluation} from './app/evaluation.js';
import {ObservationService} from './observations/service.js';
import {registerObservations} from './app/observations.js';
import {CreationConversations} from './strategies/conversations.js';
import {registerConversations} from './app/conversations.js';
import type {MarketProvider} from '../providers/gateway.js';
import {installBuiltinStrategies} from './strategies/builtin.js';
import {LegacyStrategyImport} from './strategies/legacy.js';
import {registerTrades} from './app/trades.js';

export async function createApp(directory = resolve('data'),options:{clientFactory?:(owner:string)=>BladeClient;marketProviders?:MarketProvider[];clock?:()=>Date;startWorkers?:boolean}={}) {
  const store = new Store(directory);
  const app = Fastify({logger:{redact:['req.headers.authorization','req.headers.cookie']},bodyLimit:2*1024*1024});
  await app.register(cookie);
  const tokenOf = (req: any) => (req.headers.authorization || req.headers['x-gapup-auth'])?.replace(/^Bearer /,'') || req.cookies.ta_session || '';
  const v2=registerV2(app,store,directory,tokenOf);
  const market=registerMarket(app,store,directory,tokenOf,options.marketProviders);
  const strategies=registerStrategies(app,store,directory,tokenOf);
  await installBuiltinStrategies(strategies);
  const imports=new LegacyStrategyImport(store,v2.store,strategies);
  app.post('/api/workspace/strategies/import-legacy',req=>{const credential=tokenOf(req),u=store.authenticate(credential),b=req.body as any;if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['versionId','requestId'].includes(k))||typeof b.versionId!=='string'||typeof b.requestId!=='string')throw new ApiError('请选择原版本并携带请求标识',422);return imports.import(u.id,b.versionId,b.requestId,()=>{store.authenticate(credential);});});
  const research=registerResearch(app,store,strategies,tokenOf);
  const runtime=new ResearchRuntime(store,v2.store,research,strategies,market,options.clientFactory);

  if(options.startWorkers!==false)app.addHook('onReady',()=>runtime.start());
  const evaluation=new EvaluationService(store,v2.store,strategies,market,research,runtime);
  registerEvaluation(app,store,evaluation,tokenOf);
  registerTrades(app,store,tokenOf);
  if(options.startWorkers!==false)app.addHook('onReady',()=>evaluation.startWorker());
  const observations=new ObservationService(store,v2.store,strategies,market,research,runtime,options.clock);
  registerObservations(app,store,observations,tokenOf);

  const conversations=new CreationConversations(store,v2.store,strategies,research,runtime);
  registerConversations(app,store,conversations,tokenOf);
  const followups=new ResearchFollowups(research,runtime,strategies,conversations);
  registerResearchExecution(app,store,research,runtime,tokenOf,followups);
  runtime.setApplicationTools((actor,credential)=>domainTools(observations,evaluation,actor,credential,followups));
  if(options.startWorkers!==false)app.addHook('onReady',()=>observations.start());
  app.addHook('onRequest',async (req,reply) => {
    reply.header('X-Content-Type-Options','nosniff');
    if (req.url.startsWith('/api/')) reply.header('Cache-Control','no-store');
    if (!['GET','HEAD','OPTIONS'].includes(req.method) && req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) throw new ApiError('请求来源不匹配',403);
  });
  app.setErrorHandler((error, _req, reply) => {
    const status = error instanceof ApiError ? error.statusCode : (error as any).errstr === 'constraint failed' ? 400 : (error as any).statusCode || 500;
    if (status >= 500) app.log.error({status},'业务请求失败');
    reply.code(status).send({error:error instanceof ApiError?error.message:status>=500?'服务暂不可用':'请求数据无效'});
  });
  app.get('/api/health',() => ({ok:true}));
  app.get('/api/app/bootstrap-status',() => ({required:store.needsBootstrap()}));
  app.post('/api/app/bootstrap',req => store.bootstrap(req.body as any));
  app.post('/api/auth/login',async (req,reply) => {
    const {username,password} = req.body as any;
    if (typeof username !== 'string' || typeof password !== 'string' || password.length > 1024) throw new ApiError('登录信息无效');
    const auth = await store.login(username,password);
    reply.setCookie('ta_session',auth.token,{httpOnly:true,sameSite:'strict',secure:req.protocol === 'https',path:'/',maxAge:7*86400});
    return auth;
  });
  app.get('/api/auth/me',req => {const token=tokenOf(req);try{return {record:store.authenticate(token)};}catch{try{return {record:runtime.journal.marketIdentity(token)};}catch{try{return {record:observations.identity(token)};}catch{throw new ApiError('登录或工具凭据已失效',401);}}}});
  app.post('/api/auth/logout',(req,reply) => {store.logout(tokenOf(req));reply.clearCookie('ta_session',{path:'/'});return {ok:true};});
  app.get<{Params:{name:string};Querystring:{sort?:string;filter?:string}}>('/api/records/:name',req => store.list(store.authenticate(tokenOf(req)),req.params.name,req.query.sort,req.query.filter));
  app.post<{Params:{name:string}}>('/api/records/:name',req => {
    const actor = store.authenticate(tokenOf(req));
    if(req.params.name!=='users')throw new ApiError('旧版业务已归档，请使用新版工作台',410);
    return req.params.name === 'users' ? store.createUser(actor,req.body as any) : store.save(actor,req.params.name,req.body as any);
  });
  app.patch<{Params:{name:string;id:string}}>('/api/records/:name/:id',req => {
    const actor = store.authenticate(tokenOf(req));
    if(req.params.name!=='users')throw new ApiError('旧版业务已归档，请使用新版工作台',410);
    return req.params.name === 'users' ? store.updateUser(actor,req.params.id,req.body as any) : store.save(actor,req.params.name,req.body as any,req.params.id);
  });
  app.delete<{Params:{name:string;id:string}}>('/api/records/:name/:id',req => {
    const actor = store.authenticate(tokenOf(req));
    if(req.params.name!=='users')throw new ApiError('旧版业务已归档，请使用新版工作台',410);
    return req.params.name === 'users' ? store.deleteUser(actor,req.params.id) : store.remove(actor,req.params.name,req.params.id);
  });
  app.route({method:['GET','POST'],url:'/api/gap-up/*',handler:async (req,reply) => {
    store.authenticate(tokenOf(req));
    if(req.method==='POST'&&!['/api/gap-up/tdx/config','/api/gap-up/tdx/test'].includes(req.url.split('?')[0]))throw new ApiError('旧版业务入口已归档，请使用市场资料接口',410);
    const response = await fetch(`http://127.0.0.1:8767${req.url}`,{method:req.method,headers:{Authorization:`Bearer ${tokenOf(req)}`,'Content-Type':'application/json'},
      ...(req.method === 'POST' ? {body:JSON.stringify(req.body)} : {}),signal:AbortSignal.timeout(180000)});
    return reply.code(response.status).type('application/json').send(await response.text());
  }});
  if (existsSync(resolve('dist/web/index.html'))) {
    await app.register(staticFiles,{root:resolve('dist/web'),prefix:'/'});
    app.setNotFoundHandler((req,reply) => req.url.startsWith('/api/') || req.url.startsWith('/agent/') || req.url.startsWith('/assets/')
      ? reply.code(404).send({error:'接口或资源不存在'}) : reply.sendFile('index.html'));
  }
  app.addHook('onClose',async () => {await observations.close();await evaluation.close();await runtime.close();await market.close();store.close();});
  return {app,store,v2,market,strategies,research,runtime,evaluation,observations,conversations};
}
