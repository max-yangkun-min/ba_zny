import {MarketHealth} from '../market/health.js';
import {ApiError} from '../store.js';
import type {FastifyInstance} from 'fastify';
import type {Store} from '../store.js';
import {GatewayProvider} from '../../providers/gateway.js';
import {MarketService,type MarketActor} from '../market/service.js';
import type {MarketProvider} from '../../providers/gateway.js';

export function registerMarket(app:FastifyInstance,store:Store,directory:string,tokenOf:(req:any)=>string,providers?:MarketProvider[]){
  const service=new MarketService(store,directory,providers||[new GatewayProvider('tdx',['quotes','daily','minute','calendar','industries','members','corporate_actions']),new GatewayProvider('baostock',['securities','daily','calendar','financials']),new GatewayProvider('sse',['news']),new GatewayProvider('sw',['industries','members']),new GatewayProvider('tencent',['daily']),new GatewayProvider('cninfo',['corporate_actions','announcements','financials'])]);
  const actor=(req:any):MarketActor=>{const credential=tokenOf(req),user=store.authenticate(credential);return {owner:user.id,credential,assertActive:()=>{store.authenticate(credential);}};};
  const health=new MarketHealth(store,service);
  const administrator=(req:any)=>{const a=actor(req);if(store.user(a.owner)?.role!=='admin')throw new ApiError('仅管理员可操作',403);return a;};
  app.get('/api/market/health',req=>health.list(administrator(req).owner));
  app.post('/api/market/health',(req,reply)=>reply.code(202).send(health.start(administrator(req),(req.body as any)?.requestId)));
  app.addHook('preClose',()=>health.close());
  app.get('/api/market/capabilities',req=>{const user=actor(req);return service.catalog(user.owner);});
  app.post('/api/market/query',req=>service.query(actor(req),req.body));
  app.post('/api/market/batch',req=>service.batch(actor(req),(req.body as any)?.queries));
  app.get('/api/market/datasets/:id',req=>service.dataset(actor(req),(req.params as any).id));
  app.addHook('onResponse',async(req,reply)=>{if(!['GET','HEAD'].includes(req.method)&&reply.statusCode<300&&/\/tdx\/(config|token)/.test(req.url))service.invalidate();});
  return service;
}
