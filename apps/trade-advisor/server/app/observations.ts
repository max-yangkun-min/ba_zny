import type {FastifyInstance} from 'fastify';
import type {Store} from '../store.js';
import type {ObservationService} from '../observations/service.js';
export function registerObservations(app:FastifyInstance,store:Store,observations:ObservationService,tokenOf:(req:any)=>string){
  const owner=(req:any)=>store.authenticate(tokenOf(req)).id;
  app.get('/api/workspace/observations',req=>observations.list(owner(req)));
  app.post('/api/workspace/observations',req=>{const token=tokenOf(req),id=owner(req);return observations.save(id,req.body,undefined,()=>{store.authenticate(token);});});
  app.patch('/api/workspace/observations/:id',req=>{const token=tokenOf(req),id=owner(req);return observations.save(id,req.body,(req.params as any).id,()=>{store.authenticate(token);});});
  app.get('/api/workspace/observations/:id/history',req=>observations.history(owner(req),(req.params as any).id));
  app.post('/api/workspace/observations/deliveries/:id/retry',req=>observations.retry(owner(req),(req.params as any).id));
  app.post('/api/workspace/observations/executions/:id/retry',async(req,reply)=>{const token=tokenOf(req),id=owner(req);return reply.code(202).send(await observations.retryExecution(id,(req.params as any).id,(req.body as any)?.requestId,()=>{store.authenticate(token);}));});
  app.get('/api/workspace/notifications',req=>observations.notifications(owner(req)));
  app.post('/api/workspace/notifications/:id/read',req=>observations.read(owner(req),(req.params as any).id));
}
