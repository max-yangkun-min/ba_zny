import type {FastifyInstance} from 'fastify';
import {ApiError,type Store} from '../store.js';
import {ActualTrades} from '../evaluation/trades.js';
export function registerTrades(app:FastifyInstance,store:Store,tokenOf:(req:any)=>string){
  const trades=new ActualTrades(store);
  app.get('/api/workspace/trades',req=>trades.ledger(store.authenticate(tokenOf(req)).id));
  app.post('/api/workspace/trades/preview',req=>trades.preview(store.authenticate(tokenOf(req)).id,req.body as any));
  app.post('/api/workspace/trades/confirm',req=>{const token=tokenOf(req),u=store.authenticate(token),b=req.body as any;if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['previewId','requestId'].includes(k)))throw new ApiError('确认参数无效',422);return trades.confirm(u.id,b.previewId,b.requestId,()=>{store.authenticate(token);});});
  return trades;
}
