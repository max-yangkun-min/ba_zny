import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Engine } from './engine.js';

export function registerModPreviews(app: FastifyInstance, engine: Engine) {
  const store = engine.store;
  function access(header: string | undefined) {
    if (!header?.startsWith('Bearer ') || header.length > 100) throw new Error('请使用有效的草稿预览链接');
    return store.mods.previewAccess(header.slice(7));
  }
  app.get('/api/mod-preview', async (request, reply) => {
    try {
      const {owner,draft}=access(request.headers.authorization);
      const panels=draft.config.instances.map(instance=>({instance,
        component:['notes','map','game'].includes(instance.component)?null:store.mods.component(owner,instance.component,instance.version),
        data:store.modData.snapshot(owner,{modId:draft.modId,revision:draft.baseRevision,instanceId:instance.id,draftId:draft.id}),
      }));
      return {draft,panels};
    }catch(error){return reply.code(403).send({error:engine.safeError(error)});}
  });
  app.post('/api/mod-preview/approve', async (request,reply)=>{
    try {
      const {owner,draft}=access(request.headers.authorization);
      const input=z.object({instanceId:z.uuid(),planId:z.uuid(),allowed:z.array(z.enum(['transfer','notify'])).max(2)}).strict().parse(request.body);
      return store.modData.approveDemo(owner,{modId:draft.modId,revision:draft.baseRevision,instanceId:input.instanceId,draftId:draft.id},input.planId,input.allowed);
    }catch(error){return reply.code(403).send({error:engine.safeError(error)});}
  });
  app.post('/api/mod-preview/action', async (request, reply) => {
    try {
      const {owner,draft}=access(request.headers.authorization);
      const input=z.object({instanceId:z.uuid(),action:z.string().max(64),args:z.unknown(),requestId:z.string().min(8).max(160),expectedRevision:z.number().int().nonnegative().optional()}).strict().parse(request.body);
      return await store.modData.invoke(owner,{binding:{modId:draft.modId,revision:draft.baseRevision,instanceId:input.instanceId,draftId:draft.id},action:input.action,args:input.args,requestId:input.requestId,expectedRevision:input.expectedRevision});
    }catch(error){return reply.code(403).send({error:engine.safeError(error)});}
  });
}
