import type {ProviderTool} from '@blade-hq/agent-client';
import type {AppTool} from '../market/tools.js';
import {ApiError} from '../store.js';
/** Expected domain feedback must survive the public SDK's generic RPC error mask. */
export function toolFeedback(tools:AppTool[]):ProviderTool[]{
  return tools.map(tool=>({...tool,handler:async(input,context)=>{
    try{return await tool.handler(input,context);}
    catch(error){
      if(context.signal.aborted||!(error instanceof ApiError))throw error;
      const message=error.message.replace(/TDX-[^\s"<>]+|Bearer\s+[^\s"<>]+/g,'[隐藏]').slice(0,1500);
      return {isError:true,content:[{type:'text' as const,text:message}]};
    }
  }}));
}
