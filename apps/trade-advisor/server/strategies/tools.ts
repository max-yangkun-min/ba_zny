import type {AppTool} from '../market/tools.js';
import type {StrategyService} from './service.js';

export type StrategyActor={owner:string;assertActive:()=>void};
const string={type:'string'};
const object=(properties:Record<string,unknown>,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
const files={type:'array',minItems:1,maxItems:80,items:object({path:string,content:string})};
const manifest=object({format:{const:1},name:string,description:string,conditions:{type:'array',items:string},dataRequirements:{type:'array',items:string},flow:{type:'array',items:string},inputSchema:{type:'object',additionalProperties:true},deliveries:{type:'array',items:{enum:['table','chart','markdown','file']}},recommendedTime:string},['format','name','description','conditions','dataRequirements','flow','inputSchema','deliveries']);
const snapshot=object({id:string,strategyId:string,revision:string,version:{type:['integer','null']},hash:string,created:string,manifest,files,source:{enum:['builtin','private','legacy']}});

/** Package edits use the same ownership, CAS, immutable version and receipt service as HTTP. */
export function strategyTools(service:StrategyService,actor:(sessionId:string)=>StrategyActor):AppTool[]{
  const tool=(name:string,description:string,inputSchema:Record<string,unknown>,invoke:(a:StrategyActor,p:any)=>Promise<unknown>):AppTool=>({name,description,inputSchema,outputSchema:snapshot,handler:async(input,context)=>{
    const current=actor(context.sessionId),guard=current.assertActive;
    const a={...current,assertActive:()=>{guard();if(context.signal.aborted)throw context.signal.reason;}};a.assertActive();
    const result=await invoke(a,input) as {id:string;revision:string;hash:string};a.assertActive();
    return {content:[{type:'text',text:JSON.stringify({id:result.id,revision:result.revision,hash:result.hash})}],structuredContent:result as unknown as Record<string,unknown>};
  }});
  return [
    tool('read_strategy','读取当前用户或内置策略包。业务预览和文件视图来自同一文件包；指定 revision 可读取草稿历史。',object({id:string,revision:string},['id']),(a,p)=>service.get(a.owner,p.id,p.revision)),
    tool('save_strategy','创建或修改真实策略草稿文件。修改须带 id 与 expectedRevision；保留完整 SKILL.md 与 strategy.json，可使用定性、TS、Python 或混合方法。',object({id:string,expectedRevision:string,files,strategyId:string,requestId:string},['files','requestId']),(a,p)=>service.save(a.owner,p,a.assertActive)),
    tool('copy_strategy','将可访问的策略包复制为当前用户的私有草稿；已发布包不能原地修改。',object({id:string,requestId:string}),(a,p)=>service.copy(a.owner,p.id,p.requestId,a.assertActive)),
    tool('publish_strategy','在用户确认发布后，将当前草稿修订保存为不可变版本。检查与试跑是证据，不要求固定 compute.py 或虚构已验证标记。',object({id:string,revision:string,requestId:string}),(a,p)=>service.publish(a.owner,p.id,p.revision,p.requestId,a.assertActive)),
  ];
}
