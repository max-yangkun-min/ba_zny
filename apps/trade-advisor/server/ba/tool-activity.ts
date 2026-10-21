type ActivityTool={arguments?:unknown;display_name?:string;name?:string;status?:string};
export function toolIntent(tool:ActivityTool):string|null {
 let args=tool.arguments;
 if(typeof args==='string')try{args=JSON.parse(args);}catch{return null;}
 if(!args||typeof args!=='object'||Array.isArray(args))return null;
 const value=args as Record<string,unknown>;
 const nested=value.arguments&&typeof value.arguments==='object'?value.arguments as Record<string,unknown>:null;
 const description=value.description??nested?.description;
 return typeof description==='string'&&description.trim()?description.trim():null;
}
/** Show the intent supplied for this call, without exposing commands or other arguments. */
export function toolActivityText(tool:{arguments?:unknown;display_name?:string;name?:string;status?:string},phase:string){
 const intent=toolIntent(tool)||tool.display_name||tool.name||'执行工具';
 const status=phase==='start'?'执行中':({done:'已完成',error:'执行失败',cancelled:'已取消',awaiting_answer:'等待回答',running:'执行中'} as Record<string,string>)[tool.status||'']||'已返回';
 return `${intent} · ${status}`;
}
