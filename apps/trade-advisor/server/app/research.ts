import type {ResearchFollowups} from '../research/followups.js';
import type {FastifyInstance} from 'fastify';
import type {Store} from '../store.js';
import type {StrategyService} from '../strategies/service.js';
import {ResearchService} from '../research/service.js';
import type {ResearchRuntime} from '../ba/runtime.js';
import {ApiError} from '../store.js';

export function registerResearch(app:FastifyInstance,store:Store,strategies:StrategyService,tokenOf:(req:any)=>string){
  const research=new ResearchService(store,strategies);
  const actor=(req:any)=>store.authenticate(tokenOf(req));
  app.get('/api/workspace/research',req=>research.list(actor(req).id));
  app.get('/api/workspace/research/:id',req=>research.get(actor(req).id,(req.params as any).id));
  app.get('/api/workspace/research/:id/messages',req=>research.messages(actor(req).id,(req.params as any).id,Number((req.query as any).after||0)));
  app.get('/api/workspace/research/:id/files/:fileId',async(req,reply)=>{
    const token=tokenOf(req),u=store.authenticate(token),p=req.params as any;research.get(u.id,p.id);
    const {file,bytes}=await research.files.read(u.id,p.id,p.fileId);store.authenticate(token);
    return reply.header('Content-Type','application/octet-stream').header('X-Content-Type-Options','nosniff').header('Content-Disposition',`attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(file.name)}`).send(bytes);
  });
  app.get('/api/workspace/research/:id/artifacts/:artifactId/:revision',req=>{const p=req.params as any;return research.artifact(actor(req).id,p.id,p.artifactId,Number(p.revision));});
  app.get('/api/workspace/research/:id/artifacts/:artifactId/:revision/download',async(req,reply)=>{
    const token=tokenOf(req),u=store.authenticate(token),p=req.params as any,a=research.artifact(u.id,p.id,p.artifactId,Number(p.revision));
    if(a.content.type!=='file')throw new ApiError('该产物不是文件',422);
    const {file,bytes}=await research.files.read(u.id,p.id,a.content.fileId);store.authenticate(token);
    return reply.header('Content-Type','application/octet-stream').header('X-Content-Type-Options','nosniff').header('Content-Disposition',`attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(file.name)}`).send(bytes);
  });
  // Starting/canceling is registered by the SDK host once durable execution is connected.
  return research;
}

export function registerResearchExecution(app:FastifyInstance,store:Store,research:ResearchService,runtime:ResearchRuntime,tokenOf:(req:any)=>string,followups:ResearchFollowups){
  app.get('/api/workspace/research/:id/progress',req=>{const u=store.authenticate(tokenOf(req)),id=(req.params as any).id,r=research.get(u.id,id);const execution=store.db.prepare('SELECT body FROM research_executions WHERE research_id=?').get(id) as {body:string}|undefined;return {run:{id:r.id,status:r.status,started:r.started,created:r.created,updated:r.updated,hasDelivery:!!r.delivery,error:r.error,timeoutSeconds:execution?JSON.parse(execution.body).timeout:null},messages:research.recentMessages(u.id,id),events:runtime.journal.recent(id)};});
  app.get('/api/workspace/research/:id/questions',req=>{const u=store.authenticate(tokenOf(req));return runtime.questions.list(u.id,(req.params as any).id);});
  app.post('/api/workspace/research/:id/answers',async(req,reply)=>{const token=tokenOf(req),u=store.authenticate(token);return reply.code(202).send(await runtime.answer(u.id,(req.params as any).id,req.body,()=>{store.authenticate(token);}));});
  app.get('/api/workspace/strategies/:id/trials',req=>{const u=store.authenticate(tokenOf(req)),id=(req.params as any).id;return research.trials(u.id,id);});
  app.post('/api/workspace/reviews',async(req,reply)=>{const token=tokenOf(req),u=store.authenticate(token);return reply.code(202).send(await followups.review(u.id,req.body,()=>{store.authenticate(token);}));});
  app.post('/api/workspace/research/:id/explain',async(req,reply)=>{const token=tokenOf(req),u=store.authenticate(token);return reply.code(202).send(await followups.explain(u.id,(req.params as any).id,req.body,()=>{store.authenticate(token);}));});
  app.get('/api/workspace/research/:id/discussions',req=>{const u=store.authenticate(tokenOf(req)),id=(req.params as any).id;research.get(u.id,id);return research.list(u.id).filter(r=>r.explanation?.originalResearchId===id).reverse();});
  app.post('/api/workspace/research/:id/retry',async(req,reply)=>{const token=tokenOf(req),u=store.authenticate(token);return reply.code(202).send(await followups.retry(u.id,(req.params as any).id,req.body,()=>{store.authenticate(token);}));});
  app.post('/api/workspace/research/:id/improve',async(req,reply)=>{const token=tokenOf(req),u=store.authenticate(token);return reply.code(201).send(await followups.improve(u.id,(req.params as any).id,req.body,()=>{store.authenticate(token);}));});
  app.post('/api/workspace/strategies/:id/trial',async(req,reply)=>{const token=tokenOf(req),u=store.authenticate(token),b=req.body as any;if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['input','model','requestId'].includes(k)))throw new ApiError('试跑请求字段无效',422);return reply.code(202).send(await runtime.enqueue(u.id,{versionId:(req.params as any).id,input:b.input,model:b.model,requestId:b.requestId,kind:'trial'},()=>{store.authenticate(token);}));});
  app.post('/api/workspace/research',async(req,reply)=>{const token=tokenOf(req),u=store.authenticate(token),b=req.body as any;
    if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['versionId','input','model','requestId'].includes(k)))throw new ApiError('研究请求字段无效',422);
    const run=await runtime.enqueue(u.id,b,()=>{store.authenticate(token);});return reply.code(202).send(run);
  });
  app.post('/api/workspace/research/:id/cancel',(req,reply)=>{const u=store.authenticate(tokenOf(req));return reply.code(202).send(runtime.cancel(u.id,(req.params as any).id));});
  app.get('/api/workspace/research/:id/events',req=>{const u=store.authenticate(tokenOf(req)),id=(req.params as any).id;research.get(u.id,id);return runtime.journal.events(id,Number((req.query as any).after||0));});
  app.get('/api/workspace/research/:id/execution',req=>{const u=store.authenticate(tokenOf(req)),id=(req.params as any).id;research.get(u.id,id);const e=runtime.journal.get(id);return {phase:e.phase,receipt:e.receipt,stop:e.stop,created:e.created,timeout:e.timeout};});
}
