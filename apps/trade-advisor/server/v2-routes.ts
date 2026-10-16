import type {FastifyInstance} from 'fastify';
import {BladeClient} from '@blade-hq/agent-client';
import {randomBytes,createHash} from 'node:crypto';
import {ApiError,type Store,type User} from './store.js';
import {V2Store,checkScope,checkPackage,checkAssumptions} from './v2-store.js';
import {V2Engine} from './v2-engine.js';
import {runSummary} from './v2-view.js';
import {BACKTEST_CAPABILITIES} from '../shared/backtest.js';
import {DEFAULT_ASSUMPTIONS,type JobKind} from '../shared/v2.js';
const hash=(v:any)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export function registerV2(app:FastifyInstance,legacy:Store,directory:string,tokenOf:(req:any)=>string){
  const store=new V2Store(legacy,directory),engine=new V2Engine(store);
  const actor=(req:any)=>legacy.authenticate(tokenOf(req));
  const admin=(req:any)=>{const user=actor(req);if(user.role!=='admin')throw new ApiError('仅管理员可操作',403);return user;};
  const pending=new Map<string,{owner:string;state:string;url:string;origin:string;expires:number;epoch:string}>();
  const requestId=(req:any)=>req.body?.request_id||String(req.headers['idempotency-key']||'');
  async function currentScope(req:any,value:any){
    const scope=checkScope(value);
    if(scope.mode==='industry'){
      const response=await fetch('http://127.0.0.1:8767/api/gap-up/v2/industry-tree',{headers:{Authorization:`Bearer ${tokenOf(req)}`},signal:AbortSignal.timeout(30000)});
      const tree=await response.json();if(!response.ok)throw new ApiError('通达信行业目录暂不可用，请稍后重试',503);
      const available=new Set((tree.nodes||[]).map((n:any)=>n.name));const invalid=scope.industries.filter(n=>!available.has(n));
      if(invalid.length)throw new ApiError(`所选行业不在当前通达信目录：${invalid.join('、')}。请重新选择行业。`,422);
    }
    return scope;
  }
  async function model(owner:string,value?:string){const c=engine.client(owner);const catalog=await c.models.list();const id=value||store.settings(owner).model||store.global().defaultModel||catalog.default;if(!catalog.models.some(m=>m.id===id)||catalog.unavailableModelIds?.includes(id)||catalog.unavailableProviderIds?.includes(id.split('::')[0]))throw new ApiError('当前授权账号无法使用所选模型');return id;}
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
  app.get('/api/integrations/ba/models',async req=>{const u=actor(req);return engine.client(u.id).models.list();});
  app.post('/api/integrations/ba/start',(req,reply)=>{
    const u=actor(req),state=randomBytes(24).toString('hex'),nonce=randomBytes(32).toString('base64url'),url=store.settings(u.id).baUrl||store.global().baUrl,origin=store.global().publicUrl;
    pending.set(nonce,{owner:u.id,state,url,origin,expires:Date.now()+300000,epoch:store.epoch(u.id)});reply.setCookie('ta_ba_auth',nonce,{httpOnly:true,sameSite:'lax',path:'/',secure:origin.startsWith('https:'),maxAge:300});const authorize=new URL('/api/auth/sdk/authorize',url);authorize.searchParams.set('state',state);authorize.searchParams.set('client_origin',origin);return {url:authorize.toString(),state,origin:new URL(url).origin};
  });
  app.post('/api/integrations/ba/complete',async(req,reply)=>{
    const u=actor(req),b=req.body as any,p=pending.get((req.cookies as any).ta_ba_auth);if(!p||p.owner!==u.id||p.state!==b.state||p.expires<Date.now()||p.epoch!==store.epoch(u.id)||typeof b.code!=='string')throw new ApiError('授权请求已过期');pending.delete((req.cookies as any).ta_ba_auth);reply.clearCookie('ta_ba_auth',{path:'/'});
    try{const c=new BladeClient({baseUrl:p.url,tokenStorage:'memory'});const grant=await c.auth.exchangeCode({code:b.code,state:p.state,clientOrigin:p.origin});if(store.epoch(u.id)!==p.epoch)throw new ApiError('账号已变化，请重新授权');store.actor(u.id);if(store.db.prepare('SELECT 1 FROM v2_bindings WHERE url=? AND ba_user=? AND owner<>?').get(p.url,grant.user.id,u.id))throw new ApiError('该 BA 账号已绑定另一应用用户，请使用各自的 BA 账号',409);store.db.prepare('INSERT INTO v2_bindings(owner,url,token,ba_user,epoch) VALUES(?,?,?,?,?) ON CONFLICT(owner) DO UPDATE SET url=excluded.url,token=excluded.token,ba_user=excluded.ba_user,epoch=excluded.epoch,workspace=NULL').run(u.id,p.url,store.encrypt(grant.access_token),grant.user.id,p.epoch);return {connected:true};}catch(error){if(error instanceof ApiError)throw error;throw new ApiError('BA授权交换失败，请重新连接并检查应用入口',502);}
  });
  app.delete('/api/integrations/ba',async req=>{const u=actor(req);for(const j of store.jobs(u.id).filter(j=>['queued','running'].includes(j.status)))await engine.cancel(u.id,j.id).catch(()=>undefined);store.db.prepare('DELETE FROM v2_bindings WHERE owner=?').run(u.id);return {connected:false};});
  app.get('/api/strategies',req=>store.strategies(actor(req).id));
  app.get('/api/strategies/drafts',req=>{const u=actor(req);return store.db.prepare('SELECT id FROM v2_drafts WHERE owner=? ORDER BY updated DESC').all(u.id).map((row:any)=>store.draft(u.id,row.id));});
  app.get('/api/strategies/versions/:id',req=>store.version(actor(req).id,(req.params as any).id));
  app.post('/api/strategies/drafts',req=>{const u=actor(req),b=req.body as any;return store.saveDraft(u.id,checkPackage(b.package),b.strategy_id);});
  app.get('/api/strategies/drafts/:id',req=>store.draft(actor(req).id,(req.params as any).id));
  app.patch('/api/strategies/drafts/:id',req=>{const u=actor(req),d=store.draft(u.id,(req.params as any).id);return store.saveDraft(u.id,checkPackage((req.body as any).package),d.strategy_id,d.id);});
  app.post('/api/strategies/versions/:id/copy',req=>{const u=actor(req),v=store.version(u.id,(req.params as any).id);return store.saveDraft(u.id,{...v.package,name:v.package.name+' · 我的副本'});});
  app.post('/api/strategies/drafts/:id/publish',req=>store.publish(actor(req).id,(req.params as any).id));
  app.get('/api/creation-chats',req=>engine.chats.list(actor(req).id));
  app.post('/api/creation-chats',req=>engine.chats.create(actor(req).id,(req.body as any)?.draft_id));
  app.get('/api/creation-chats/:id',req=>engine.chats.view(actor(req).id,(req.params as any).id));
  app.post('/api/creation-chats/:id/messages',async(req,reply)=>{const u=actor(req),id=(req.params as any).id,b=req.body as any;engine.chats.require(u.id,id);const j=engine.chats.send(u.id,id,{...b,request_id:requestId(req)},await model(u.id,b.model));return reply.code(202).send(j);});
  app.post('/api/strategies/generate',async(req,reply)=>{const u=actor(req),b=req.body as any;if(typeof b.intent!=='string'||!b.intent.trim()||b.intent.length>16000)throw new ApiError('请描述策略意图');const draft=b.draft_id?store.draft(u.id,b.draft_id):null;const j=store.createJob(u.id,'generate',{intent:b.intent,package:draft?.package||null,strategy_id:draft?.strategy_id||null,base_draft_id:draft?.id||null},requestId(req),await model(u.id,b.model));return reply.code(202).send(j);});
  app.post('/api/strategies/validate',async(req,reply)=>{const u=actor(req),b=req.body as any;const p=b.draft_id?store.draft(u.id,b.draft_id).package:store.version(u.id,b.version_id).package;const j=store.createJob(u.id,'validate',{package:p,draft_id:b.draft_id||null,version_id:b.version_id||null,scope:await currentScope(req,b.scope||{mode:'all',industries:[]})},requestId(req),await model(u.id,b.model));return reply.code(202).send(j);});
  app.get('/api/runs',req=>{const jobs=store.jobs(actor(req).id,(req.query as any).kind);return (req.query as any).view==='summary'?jobs.map(runSummary):jobs;});
  app.get('/api/runs/:id',req=>{const job=store.requireJob(actor(req).id,(req.params as any).id);return (req.query as any).view==='summary'?runSummary(job):job;});
  app.get('/api/runs/:id/events',req=>store.events(actor(req).id,(req.params as any).id,Math.max(0,Number((req.query as any).after)||0)));
  app.get('/api/runs/:id/questions',req=>{const u=actor(req),id=(req.params as any).id;store.requireJob(u.id,id);return store.db.prepare('SELECT tool_id,body FROM v2_questions WHERE job_id=? AND answered=0').all(id).map((row:any)=>({id:row.tool_id,...JSON.parse(row.body)}));});
  app.post('/api/runs/:id/answer',req=>engine.answer(actor(req).id,(req.params as any).id,req.body));
  app.post('/api/runs',async(req,reply)=>{const u=actor(req),b=req.body as any,v=store.version(u.id,b.version_id);if(!v.validated)throw new ApiError('该版本须先通过真实沙盒验证',409);const j=store.createJob(u.id,'recommend',{version_id:v.id,package:v.package,scope:await currentScope(req,b.scope),assumptions:checkAssumptions(b.assumptions||DEFAULT_ASSUMPTIONS)},requestId(req),await model(u.id,b.model));return reply.code(202).send(j);});
  app.post('/api/runs/:id/cancel',async req=>{const u=actor(req);await engine.cancel(u.id,(req.params as any).id);return {canceled:true};});
  app.post('/api/runs/:id/retry',async(req,reply)=>{const u=actor(req),old=store.requireJob(u.id,(req.params as any).id);if(old.kind!=='recommend'||!['failed','canceled'].includes(old.status))throw new ApiError('只能重试已失败或取消的推荐',409);const frozen={...old.input,retry_of:old.id};const j=store.createJob(u.id,'recommend',frozen,requestId(req),await model(u.id,old.model||undefined));if(old.input.subscription_id)store.db.prepare('UPDATE v2_ticks SET job_id=?,status=?,reason=NULL WHERE subscription_id=? AND job_id=?').run(j.id,j.status,old.input.subscription_id,old.id);return reply.code(202).send(j);});
  app.get('/api/backtests/capabilities',req=>{actor(req);return BACKTEST_CAPABILITIES;});
  app.get('/api/backtests/data',async req=>{admin(req);const r=await fetch('http://127.0.0.1:8767/api/gap-up/v2/history/status',{headers:{Authorization:`Bearer ${tokenOf(req)}`},signal:AbortSignal.timeout(10000)});if(!r.ok)throw new ApiError('历史数据状态暂不可用',503);return r.json();});
  app.post('/api/backtests/data-check',async(req,reply)=>{const u=admin(req),b=req.body as any;const start=String(b.start||''),end=String(b.end||''),code=String(b.code||'');const from=Date.parse(start+'T00:00:00Z'),to=Date.parse(end+'T00:00:00Z'),today=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'});if(!/^\d{6}\.(SH|SZ)$/.test(code)||!/^\d{4}-\d{2}-\d{2}$/.test(start)||!/^\d{4}-\d{2}-\d{2}$/.test(end)||!Number.isFinite(from)||!Number.isFinite(to)||new Date(from).toISOString().slice(0,10)!==start||new Date(to).toISOString().slice(0,10)!==end||start>end||end>today||to-from>366*86400000)throw new ApiError('请选择沪深代码和不晚于今天、最长366天的历史区间');return reply.code(202).send(store.createJob(u.id,'probe',{history:true,code,start,end},requestId(req),null));});
  app.post('/api/backtests/snapshot',async(req,reply)=>{const u=admin(req),b=req.body as any,scope=await currentScope(req,b.scope);if(scope.mode!=='industry'||scope.industries.length>10)throw new ApiError('请选择1至10个行业采集快照');return reply.code(202).send(store.createJob(u.id,'probe',{snapshot:true,scope},requestId(req),null));});
  app.get('/api/reviews/analyses',req=>{const jobs=store.jobs(actor(req).id,'review_analysis');return (req.query as any).view==='summary'?jobs.map(runSummary):jobs;});
  app.post('/api/reviews/analyze',async(req,reply)=>{const u=actor(req),b=req.body as any,r=store.requireJob(u.id,b.recommendation_id);if(r.kind!=='recommend'||r.status!=='completed')throw new ApiError('请选择已完成推荐');if(!r.result.picks?.length)throw new ApiError('原推荐没有标的，无需股票智能跟踪');const j=store.createJob(u.id,'review_analysis',{recommendation_id:r.id,as_of:new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'}),version_id:r.input.version_id,scope:r.input.scope,package:r.input.package,recommended_at:r.updated},requestId(req),await model(u.id,b.model));return reply.code(202).send(j);});
  for(const [path,kind] of [['/api/backtests','backtest'],['/api/reviews','review']] as const){
    app.get(path,req=>{const jobs=store.jobs(actor(req).id,kind);return (req.query as any).view==='summary'?jobs.map(runSummary):jobs;});
    app.post(path,async(req,reply)=>{const u=actor(req),b=req.body as any;let input:any;
      if(kind==='backtest'){throw new ApiError(BACKTEST_CAPABILITIES.message,422);}
      else{const r=store.requireJob(u.id,b.recommendation_id);if(r.kind!=='recommend'||r.status!=='completed')throw new ApiError('请选择已完成推荐');const current=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'}),earliest=new Date(r.updated).toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'}),date=b.as_of||current;if(typeof date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date||date<earliest||date>current)throw new ApiError('评估日期须在原推荐日期与今天之间');input={recommendation_id:r.id,as_of:date,version_id:r.input.version_id,scope:r.input.scope,package:{name:r.input.package.name},recommended_at:r.updated};}
      store.binding(u.id);const j=store.createJob(u.id,kind,input,requestId(req),null);return reply.code(202).send(j);
    });
  }
  app.get('/api/subscriptions',req=>{const u=actor(req);return {subscriptions:store.subscriptions(u.id),ticks:store.db.prepare('SELECT t.* FROM v2_ticks t JOIN v2_subscriptions s ON s.id=t.subscription_id WHERE s.owner=? ORDER BY day DESC LIMIT 100').all(u.id),delivery:store.db.prepare('SELECT * FROM v2_delivery WHERE owner=?').all(u.id)};});
  app.post('/api/subscriptions',async req=>{const u=actor(req),b=req.body as any;const v=store.version(u.id,b.version_id);if(!v.validated)throw new ApiError('订阅版本须先验证');return store.subscription(u.id,{...b,model:await model(u.id,b.model)});});
  app.patch('/api/subscriptions/:id',async req=>{const u=actor(req),id=(req.params as any).id,old=store.subscriptions(u.id).find(s=>s.id===id);if(!old)throw new ApiError('订阅不存在',404);const next={...old,...(req.body as any)},version=store.version(u.id,next.version_id);if(!version.validated)throw new ApiError('订阅版本须先验证');if(next.enabled&&(next.model!==old.model||next.version_id!==old.version_id))next.model=await model(u.id,next.model);return store.subscription(u.id,next,id);});
  app.post('/api/notifications/retry/:id',req=>{const u=actor(req);const j=store.requireJob(u.id,(req.params as any).id);store.deliver(j);return {delivered:true};});
  app.get('/api/notifications',req=>store.db.prepare('SELECT * FROM v2_notifications WHERE owner=? ORDER BY created DESC LIMIT 150').all(actor(req).id));
  app.patch('/api/notifications/:id',req=>{const u=actor(req),r=store.db.prepare('UPDATE v2_notifications SET read=1 WHERE id=? AND owner=?').run((req.params as any).id,u.id);if(!r.changes)throw new ApiError('通知不存在',404);return {read:true};});
  app.get('/api/quota',req=>store.quota(actor(req).id));
  app.get('/api/integrations/tdx/probes',req=>{const u=admin(req);return store.jobs(u.id,'probe');});
  app.post('/api/integrations/tdx/probes',(req,reply)=>{const u=admin(req);return reply.code(202).send(store.createJob(u.id,'probe',{},requestId(req),null));});
  app.get('/api/quota/usage',req=>{admin(req);const users=legacy.list(actor(req),'users');return {date:new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'}),users:Object.fromEntries(users.map(u=>[u.id,store.quota(u.id,true)]))};});
  app.route({method:['GET','POST','DELETE'],url:'/api/mcp',handler:async(req,reply)=>{
    if(req.headers.origin)throw new ApiError('工具只接受服务端调用',403);const cap=tokenOf(req);const job=store.resolveCapability(cap);if(req.method!=='POST')return reply.code(405).send();const b=req.body as any;
    const response=(result:any)=>({jsonrpc:'2.0',id:b.id,result});
    if(b.method==='initialize')return response({protocolVersion:b.params?.protocolVersion||'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'trade-advisor',version:'2.0.0'}});
    if(b.method==='notifications/initialized')return reply.code(202).send();
    const definitions=[{name:'task_context',description:'读取当前身份绑定的任务、版本、研究范围和结果格式。',inputSchema:{type:'object',properties:{},additionalProperties:false}},
      {name:'get_data',description:'读取已接入的通达信数据，保留来源与时点。sector_tree 获取目录，industry_members 的 params.names 指定目录中的行业；daily 的 params.code 为证券代码。缺失时明确失败。',inputSchema:{type:'object',properties:{key:{type:'string',enum:['quote','quotes','daily','calendar','industry_members','sector_tree','corporate_actions']},params:{type:'object'}},required:['key'],additionalProperties:false}},
      {name:'report_progress',description:'报告取数、脚本计算或分析的业务事件，不发布内部推理或密钥。',inputSchema:{type:'object',properties:{stage:{type:'string',enum:['data','compute','analyze','save']},message:{type:'string',maxLength:1000}},required:['stage','message'],additionalProperties:false}},
      {name:'get_data_batch',description:'同一任务批量取数，每批最多20个请求；逐项检查冻结行业与历史边界，部分失败保留原因。',inputSchema:{type:'object',properties:{queries:{type:'array',minItems:1,maxItems:20,items:{type:'object',properties:{key:{type:'string',enum:['quote','quotes','daily','calendar','industry_members','sector_tree','corporate_actions']},params:{type:'object'}},required:['key']}}},required:['queries']}},
      {name:'submit_result',description:'保存当前任务的结构化结果。生成返回完整策略包；验证须真实执行compute.py并返回validated、script_exit_code、calculation_evidence；推荐返回task_context指定结构。',inputSchema:{type:'object',properties:{request_id:{type:'string',minLength:8},result:job.kind==='recommend'?engine.context(job).recommendation_schema:job.kind==='generate'&&!job.input.conversation_id?engine.context(job).strategy_package_schema:{type:'object'}},required:['request_id','result'],additionalProperties:false}}];
    if(b.method==='tools/list')return response({tools:job.kind==='generate'?definitions.filter(t=>!['get_data','get_data_batch'].includes(t.name)):definitions});
    if(b.method!=='tools/call')return {jsonrpc:'2.0',id:b.id,error:{code:-32601,message:'未知工具方法'}};
    try{const name=b.params?.name,input=b.params?.arguments||{};let result:any;
      if(name==='task_context'){if(req.headers['x-trade-client']==='sandbox-cli'){store.db.prepare('INSERT OR REPLACE INTO v2_evidence VALUES(?,?,?)').run(job.id,'sandbox-connectivity',JSON.stringify({key:'sandbox_connectivity',source:'业务 CLI',connected:true,received_at:new Date().toISOString()}));store.event(job.id,'connect','收到当前任务 CLI 的真实业务请求');}result=engine.context(job);}
      else if(name==='get_data')result=await engine.data(job,input.key,input.params);
      else if(name==='get_data_batch')result=await engine.dataBatch(job,input.queries);
      else if(name==='report_progress'){if(!['data','compute','analyze','save'].includes(input.stage)||typeof input.message!=='string')throw new ApiError('进度格式无效');store.event(job.id,input.stage,input.message.replace(/TDX-[^\s"<>]+/g,'[隐藏]'));result={recorded:true};}
      else if(name==='submit_result'){if(typeof input.request_id!=='string'||input.request_id.length<8)throw new ApiError('请求标识无效');const old=store.db.prepare('SELECT * FROM v2_receipts WHERE job_id=? AND request_id=?').get(job.id,input.request_id) as any;const digest=hash(input);if(old){if(old.digest!==digest)throw new ApiError('幂等请求内容不一致');result=JSON.parse(old.result);}else{result=engine.submit(job,input);store.db.prepare('INSERT INTO v2_receipts VALUES(?,?,?,?)').run(job.id,input.request_id,digest,JSON.stringify(result));}}
      else throw new ApiError('未知工具');return response({content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result});
    }catch(error){const message=(error instanceof ApiError?error.message:'工具执行失败，未保存结果').replace(/TDX-[^\s"<>]+|Bearer\s+[^\s"<>]+/g,'[隐藏]');if(b.params?.name==='get_data'||b.params?.name==='submit_result')store.event(job.id,b.params.name==='get_data'?'data_error':'save_error',message);return response({isError:true,content:[{type:'text',text:message}]});}
  }});
  app.addHook('onReady',()=>engine.start());
  return {store,engine};
}
