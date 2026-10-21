import type {FastifyInstance} from 'fastify';
import {ApiError,type Store} from '../store.js';
import {StrategyService} from '../strategies/service.js';
export function registerStrategies(app:FastifyInstance,store:Store,directory:string,tokenOf:(req:any)=>string){
  const strategies=new StrategyService(store,directory);
  const actor=(req:any)=>{const token=tokenOf(req),u=store.authenticate(token);return {...u,guard:()=>{store.authenticate(token);}};};
  const body=(req:any,keys:string[])=>{const b=req.body;if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!keys.includes(k)))throw new ApiError('请求包含无效字段',422);return b;};
  app.get('/api/workspace/strategies',req=>strategies.list(actor(req).id));
  app.get('/api/workspace/strategies/:id',async req=>{const u=actor(req),s=await strategies.get(u.id,(req.params as any).id,(req.query as any).revision);u.guard();return s;});
  app.get('/api/workspace/strategies/:id/revisions',req=>strategies.revisions(actor(req).id,(req.params as any).id));
  app.get('/api/workspace/strategies/:id/compare/:other',req=>{const u=actor(req),p=req.params as any;return strategies.compare(u.id,p.id,p.other);});
  app.post('/api/workspace/strategies',req=>{const u=actor(req),b=body(req,['files','strategyId','requestId']);if(!b.requestId)throw new ApiError('保存需要请求标识',422);return strategies.save(u.id,{files:b.files,strategyId:b.strategyId,requestId:b.requestId},u.guard);});
  app.patch('/api/workspace/strategies/:id',req=>{const u=actor(req),b=body(req,['files','expectedRevision','requestId']);if(!b.requestId)throw new ApiError('保存需要请求标识',422);return strategies.save(u.id,{id:(req.params as any).id,files:b.files,expectedRevision:b.expectedRevision,requestId:b.requestId},u.guard);});
  app.post('/api/workspace/strategies/:id/copy',req=>{const u=actor(req),b=body(req,['requestId']);if(!b.requestId)throw new ApiError('复制需要请求标识',422);return strategies.copy(u.id,(req.params as any).id,b.requestId,u.guard);});
  app.post('/api/workspace/strategies/:id/edit',req=>{const u=actor(req),b=body(req,['requestId']);if(!b.requestId)throw new ApiError('迭代需要请求标识',422);return strategies.editVersion(u.id,(req.params as any).id,b.requestId,u.guard);});
  app.post('/api/workspace/strategies/:id/publish',req=>{const u=actor(req),b=body(req,['revision','requestId']);return strategies.publish(u.id,(req.params as any).id,b.revision,b.requestId,u.guard);});
  return strategies;
}
