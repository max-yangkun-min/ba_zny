import type {FastifyInstance} from 'fastify';
import type {Store} from '../store.js';
import {ApiError} from '../store.js';
import type {EvaluationService} from '../evaluation/service.js';
export function registerEvaluation(app:FastifyInstance,store:Store,evaluation:EvaluationService,tokenOf:(req:any)=>string){
  app.get('/api/workspace/backtests/preflight/:id',req=>evaluation.preflightResult(store.authenticate(tokenOf(req)).id,(req.params as any).id));
  app.get('/api/workspace/backtests',req=>evaluation.list(store.authenticate(tokenOf(req)).id));
  app.get('/api/workspace/backtests/:id',req=>evaluation.get(store.authenticate(tokenOf(req)).id,(req.params as any).id));
  app.post('/api/workspace/backtests/preflight',req=>{const token=tokenOf(req),user=store.authenticate(token);return evaluation.preflight(user.id,req.body,()=>{store.authenticate(token);},token);});
  app.post('/api/workspace/backtests',async(req,reply)=>{const token=tokenOf(req),user=store.authenticate(token),body=req.body as any;if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['preflightId','requestId'].includes(k))||typeof body.preflightId!=='string'||typeof body.requestId!=='string')throw new ApiError('启动回测需要预检和请求标识',422);return reply.code(202).send(await evaluation.start(user.id,body.preflightId,body.requestId,()=>{store.authenticate(token);}));});
  app.post('/api/workspace/backtests/:id/cancel',(req,reply)=>reply.code(202).send(evaluation.cancel(store.authenticate(tokenOf(req)).id,(req.params as any).id)));
}
