import type {FastifyInstance} from 'fastify';
import type {Store} from '../store.js';
import type {CreationConversations} from '../strategies/conversations.js';
export function registerConversations(app:FastifyInstance,store:Store,conversations:CreationConversations,tokenOf:(req:any)=>string){
  app.get('/api/workspace/conversations',req=>conversations.list(store.authenticate(tokenOf(req)).id));
  app.get('/api/workspace/conversations/:id',req=>conversations.get(store.authenticate(tokenOf(req)).id,(req.params as any).id));
  app.post('/api/workspace/conversations',req=>{const token=tokenOf(req),u=store.authenticate(token);return conversations.open(u.id,req.body,()=>{store.authenticate(token);});});
  app.post('/api/workspace/conversations/:id/messages',async(req,reply)=>{const token=tokenOf(req),u=store.authenticate(token);return reply.code(202).send(await conversations.send(u.id,(req.params as any).id,req.body,()=>{store.authenticate(token);}));});
}
