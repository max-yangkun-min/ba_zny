import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ApiError, Store } from './store.js';
import { registerV2 } from './v2-routes.js';

export async function createApp(directory = resolve('data')) {
  const store = new Store(directory);
  const app = Fastify({logger:{redact:['req.headers.authorization','req.headers.cookie']},bodyLimit:2*1024*1024});
  await app.register(cookie);
  const tokenOf = (req: any) => (req.headers.authorization || req.headers['x-gapup-auth'])?.replace(/^Bearer /,'') || req.cookies.ta_session || '';
  const v2=registerV2(app,store,directory,tokenOf);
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
  app.get('/api/auth/me',req => {try{return {record:store.authenticate(tokenOf(req))};}catch{const job=v2.store.resolveCapability(tokenOf(req));return {record:v2.store.actor(job.owner)};}});
  app.post('/api/auth/logout',(req,reply) => {store.logout(tokenOf(req));reply.clearCookie('ta_session',{path:'/'});return {ok:true};});
  app.get<{Params:{name:string};Querystring:{sort?:string;filter?:string}}>('/api/records/:name',req => store.list(store.authenticate(tokenOf(req)),req.params.name,req.query.sort,req.query.filter));
  app.post<{Params:{name:string}}>('/api/records/:name',req => {
    const actor = store.authenticate(tokenOf(req));
    return req.params.name === 'users' ? store.createUser(actor,req.body as any) : store.save(actor,req.params.name,req.body as any);
  });
  app.patch<{Params:{name:string;id:string}}>('/api/records/:name/:id',req => {
    const actor = store.authenticate(tokenOf(req));
    return req.params.name === 'users' ? store.updateUser(actor,req.params.id,req.body as any) : store.save(actor,req.params.name,req.body as any,req.params.id);
  });
  app.delete<{Params:{name:string;id:string}}>('/api/records/:name/:id',req => {
    const actor = store.authenticate(tokenOf(req));
    return req.params.name === 'users' ? store.deleteUser(actor,req.params.id) : store.remove(actor,req.params.name,req.params.id);
  });
  app.route({method:['GET','POST'],url:'/api/gap-up/*',handler:async (req,reply) => {
    store.authenticate(tokenOf(req));
    const response = await fetch(`http://127.0.0.1:8767${req.url}`,{method:req.method,headers:{Authorization:`Bearer ${tokenOf(req)}`,'Content-Type':'application/json'},
      ...(req.method === 'POST' ? {body:JSON.stringify(req.body)} : {}),signal:AbortSignal.timeout(180000)});
    return reply.code(response.status).type('application/json').send(await response.text());
  }});
  if (existsSync(resolve('dist/web/index.html'))) {
    await app.register(staticFiles,{root:resolve('dist/web'),prefix:'/'});
    app.setNotFoundHandler((req,reply) => req.url.startsWith('/api/') || req.url.startsWith('/agent/') || req.url.startsWith('/assets/')
      ? reply.code(404).send({error:'接口或资源不存在'}) : reply.sendFile('index.html'));
  }
  app.addHook('onClose',async () => {await v2.engine.close();store.close();});
  return {app,store,v2};
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {app} = await createApp();
  const python = spawn(process.env.TRADE_ADVISOR_PYTHON || 'python3',['scripts/gap_up_server.py','8767'],{stdio:'inherit'});
  let closing = false;
  const close = async () => {if (closing) return;closing=true;python.kill();await app.close();};
  python.on('error',error => {app.log.error(error);void close().then(() => process.exit(1));});
  python.on('exit',() => {if (!closing) void close().then(() => process.exit(1));});
  for (const signal of ['SIGINT','SIGTERM'] as const) process.once(signal,() => {void close().then(() => process.exit(0));});
  try {await app.listen({host:process.env.TRADE_ADVISOR_HOST || '127.0.0.1',port:21031});} catch (error) {await close();throw error;}
}
