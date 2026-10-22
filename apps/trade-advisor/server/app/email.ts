import type {FastifyInstance} from 'fastify';
import {ApiError,type Store} from '../store.js';
import type {EmailService} from '../email.js';

export function registerEmail(app:FastifyInstance,store:Store,email:EmailService,tokenOf:(req:any)=>string){
  const admin=(req:any)=>{const user=store.authenticate(tokenOf(req));if(user.role!=='admin')throw new ApiError('仅管理员可操作',403);};
  app.get('/api/email/identity',async req=>({...await email.identity(store.authenticate(tokenOf(req)).id),enabled:email.configuration().enabled}));
  app.get('/api/email/settings',req=>{admin(req);return email.configuration();});
  app.patch('/api/email/settings',req=>{
    admin(req);const body=req.body as any;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['enabled','apiKey'].includes(k))||typeof body.enabled!=='boolean'||body.apiKey!==undefined&&(typeof body.apiKey!=='string'||body.apiKey.length>1000))throw new ApiError('邮件配置格式无效',422);
    return email.configure(body.enabled,body.apiKey?.trim()||undefined);
  });
}
