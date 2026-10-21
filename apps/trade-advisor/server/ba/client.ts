import {BladeClient} from '@blade-hq/agent-client';
import {ApiError} from '../store.js';
import type {V2Store} from '../v2-store.js';
/** Keep upstream credentials on the application host and expose actionable errors. */
export function userClient(auth:V2Store,owner:string){
 const binding=auth.binding(owner);
 return new BladeClient({baseUrl:binding.url,token:auth.decrypt(binding.token),tokenStorage:'memory',fetchImpl:async(input,init)=>{
   const response=await fetch(input,{...init,signal:init?.signal?AbortSignal.any([init.signal,AbortSignal.timeout(30000)]):AbortSignal.timeout(30000)});
   if(response.status===401){auth.db.prepare('DELETE FROM logins WHERE owner=?').run(owner);throw new ApiError('登录已过期，请重新登录',401);}
   if(response.status===403)throw new ApiError('当前账号没有使用此功能的权限',403);
   return response;
 }});
}
