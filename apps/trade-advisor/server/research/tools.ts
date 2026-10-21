import type {AppTool} from '../market/tools.js';
import type {ResearchActor,ResearchService} from './service.js';
import type {BladeClient} from '@blade-hq/agent-client';

const requestId={type:'string',pattern:'^[a-zA-Z0-9_.:-]{8,160}$',description:'8至160位字母、数字或_.:-；同一写入重试保持不变，不同内容使用不同标识。'};
const string={type:'string'},integer={type:'integer',minimum:1};
const object=(properties:Record<string,unknown>,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
const reference=object({id:string,revision:integer});
const column=object({key:string,label:string});
const row={type:'object',additionalProperties:true};
const content={oneOf:[object({type:{const:'markdown'},text:string}),object({type:{const:'table'},columns:{type:'array',minItems:1,items:column},rows:{type:'array',items:row}}),object({type:{const:'chart'},chart:{enum:['line','bar']},x:string,series:{type:'array',minItems:1,items:column},rows:{type:'array',items:row}}),object({type:{const:'file'},fileId:string,name:string,size:{type:'integer',minimum:0},sha256:string,mime:string})]};
const block={oneOf:[...content.oneOf,object({type:{const:'artifact'},artifactId:string,revision:integer}),object({type:{const:'choices'},question:string,multiple:{type:'boolean'},options:{type:'array',minItems:1,maxItems:12,items:string}})]};
const strings={type:'array',maxItems:200,items:string};
const delivery={decisionArtifact:reference,summary:string,artifacts:{type:'array',maxItems:40,items:reference},datasetIds:strings,outcome:{enum:['recommendations','no_recommendation','insufficient_data','analysis','strategy_updated','discussion']}};

const deliveryRequired=Object.keys(delivery).filter(k=>k!=='decisionArtifact');

/** Every handler derives its research from the verified provider/session association. */
export function researchTools(service:ResearchService,actor:(sessionId:string)=>ResearchActor,client?:Pick<BladeClient,'responseFromInit'>):AppTool[]{
  const tool=(name:string,description:string,inputSchema:Record<string,unknown>,outputSchema:Record<string,unknown>,invoke:(a:ResearchActor,p:any)=>unknown):AppTool=>({name,description,inputSchema,outputSchema,handler:async(input,context)=>{
    const current=actor(context.sessionId),guard=current.assertActive;
    const a={...current,assertActive:()=>{guard();if(context.signal.aborted)throw context.signal.reason;}};a.assertActive();
    const result=await invoke(a,input);a.assertActive();
    return {content:[{type:'text',text:JSON.stringify({saved:true,tool:name,...(result&&typeof result==='object'&&'id' in result?{id:result.id}:{})})}],structuredContent:result as Record<string,unknown>};
  }});
  const files:AppTool[]=client?[{name:'save_file_artifact',description:'从本次研究关联的 BA 沙盒读取明确文件，保存为私有文件产物及固定版本。最多20 MiB，只返回哈希和文件引用；不把文件内容放入模型上下文。',inputSchema:object({requestId,path:string,title:string,id:string,expectedRevision:integer,datasetIds:strings},['requestId','path','title','datasetIds']),outputSchema:object({id:string,revision:integer,kind:string,title:string,content,datasetIds:strings,created:string}),handler:async(p,context)=>{
    const current=actor(context.sessionId),a={...current,assertActive:()=>{current.assertActive();service.assertSession(current);if(context.signal.aborted)throw context.signal.reason;}};
    a.assertActive();const file=await service.files.capture(a,p.path as string,p.requestId as string,client,context.signal);a.assertActive();
    const result=service.saveArtifact(a,{requestId:p.requestId as string,title:p.title as string,id:p.id as string|undefined,expectedRevision:p.expectedRevision as number|undefined,datasetIds:p.datasetIds as string[],content:file});
    return {content:[{type:'text',text:JSON.stringify({saved:true,id:result.id,revision:result.revision,size:file.size,sha256:file.sha256})}],structuredContent:result};
  }}]:[];
  return [...files,
    tool('send_user_message','发布真实进展、发现、澄清或交付消息；身份与研究由当前会话确定。重试使用相同 requestId。',object({requestId,kind:{enum:['progress','finding','question','delivery','reply']},text:string,blocks:{type:'array',maxItems:40,items:block}}),object({id:string,sequence:integer,kind:string,text:string,blocks:{type:'array',items:block},created:string}),(a,p)=>service.message(a,p)),
    tool('save_artifact','创建或更新研究报告、表格、图表；更新须带 id 与 expectedRevision，历史 revision 不变。',object({requestId,id:string,expectedRevision:integer,title:string,content,datasetIds:strings},['requestId','title','content','datasetIds']),object({id:string,revision:integer,kind:string,title:string,content,datasetIds:strings,created:string}),(a,p)=>service.saveArtifact(a,p)),
    tool('read_artifact','读取当前研究的明确产物版本。',object({id:string,revision:integer}),object({id:string,revision:integer,kind:string,title:string,content,datasetIds:strings,created:string}),(a,p)=>service.artifact(a.owner,a.researchId,p.id,p.revision)),
    tool('submit_research','保存正式结果并固定产物版本及证据。历史回测有信号时必须以 decisionArtifact 指向 artifacts 中的信号表固定版本，字段按 decisionTable 映射；不能靠表标题选择。无推荐可以省略该引用。发布消息、正式提交、执行结束分别记录。',object({requestId,...delivery},['requestId',...deliveryRequired]),object({researchId:string,delivery:object(delivery,deliveryRequired)}),(a,p)=>service.submit(a,p)),
  ];
}
