import type {ResearchFollowups} from '../research/followups.js';
import type {AppTool} from '../market/tools.js';
import type {ResearchActor} from '../research/service.js';
import type {ObservationService} from '../observations/service.js';
import type {EvaluationService} from '../evaluation/service.js';
import {ApiError} from '../store.js';

const string={type:'string',minLength:1};
const object=(properties:Record<string,unknown>,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
const dictionary={type:'object',additionalProperties:true};
const confirmed={const:true};
const origin=object({originalResearchId:string,objects:{type:'array',minItems:1,maxItems:100,items:string},conditions:string,goal:string});
const schedule=object({versionId:string,input:dictionary,model:string,time:{type:'string',pattern:'^([01]\\d|2[0-3]):[0-5]\\d$'},frequency:{enum:['daily','weekly']},enabled:{type:'boolean'},origin,requestId:string,expectedRevision:string},['versionId','input','model','time','enabled','requestId']);
const backtest=object({mode:{enum:['strict-pit','snapshot-price']},versionId:string,input:dictionary,start:{type:'string',format:'date'},end:{type:'string',format:'date'},frequency:{enum:['daily','weekly','monthly']},scope:object({classification:{enum:['sw','tdx']},version:string,industries:{type:'array',minItems:1,items:string}}),model:string,assumptions:object({entry:{enum:['open','close']},holdDays:{type:'integer',minimum:1},position:{type:'number',exclusiveMinimum:0,maximum:100},cost:{type:'number',minimum:0},benchmark:string,adjustment:{enum:['point-in-time','none']}}),initialCapital:{type:'number',exclusiveMinimum:0},slippageBps:{type:'number',minimum:0},signal:object({title:string,codeField:string,actionField:string})},['versionId','input','start','end','scope','model','assumptions','initialCapital','slippageBps','signal']);
const strings={type:'array',items:string};
const record=(properties:Record<string,unknown>,required=Object.keys(properties))=>({...object(properties,required),additionalProperties:true});
const observation=record({id:string,revision:string,versionId:string,strategyName:string,input:dictionary,model:string,time:string,frequency:{enum:['daily','weekly']},origin,enabled:{type:'boolean'},created:string,updated:string},['id','revision','versionId','strategyName','input','model','time','enabled','created','updated']);
const research=record({id:string,kind:{enum:['research','trial','creation','review','explanation','backtest']},status:{enum:['queued','running','completed','failed','canceled']},strategyVersionId:{type:['string','null']},input:dictionary,model:string,sessionId:{type:['string','null']},delivery:{type:['object','null'],additionalProperties:true}},['id','kind','status','strategyVersionId','input','model','sessionId','delivery']);
const evaluationJob=record({id:string,status:{enum:['queued','running','completed','failed','canceled']},preflightId:string,request:backtest,strategyHash:string,datasetIds:strings,days:strings,researchIds:{type:'object',additionalProperties:string},completedDays:{type:'integer',minimum:0},result:{type:['object','null'],additionalProperties:true},error:{type:['string','null']},created:string,updated:string});
const preflight=record({id:string,status:{enum:['preparing','ready','blocked','failed']},ready:{type:'boolean'},request:backtest,strategyHash:string,datasetIds:strings,days:strings,issues:{type:'array',items:record({capability:string,reason:string,date:string,code:string},['capability','reason'])},warnings:strings,progress:string,created:string,expires:string},['id','ready','request','strategyHash','datasetIds','days','issues','created','expires']);
function output(name:string):Record<string,unknown>{
  if(name==='list_observations')return object({observations:{type:'array',items:observation}});
  if(name==='read_observation')return object({observation,history:{type:'array',items:dictionary}});
  if(['save_observation','set_observation_enabled','upgrade_observation_version'].includes(name))return observation;
  if(['start_research_review','explain_research_result','retry_observation_execution'].includes(name))return research;
  if(name==='improve_research_strategy')return object({id:string,draftId:string});
  if(name==='retry_observation_delivery')return object({ok:{const:true}});
  if(name==='list_evaluations')return object({evaluations:{type:'array',items:evaluationJob}});
  if(['prepare_backtest','read_backtest_preflight'].includes(name))return preflight;
  return evaluationJob;
}

/** HTTP and tools share domain checks; ownership and credentials are never tool arguments. */
export function domainTools(observations:ObservationService,evaluation:EvaluationService,actor:(sessionId:string)=>ResearchActor,credential:string,followups:ResearchFollowups):AppTool[]{
  const tool=(name:string,description:string,inputSchema:Record<string,unknown>,invoke:(a:ResearchActor,p:any)=>unknown):AppTool=>({name,description,inputSchema,outputSchema:output(name),handler:async(p,c)=>{
    const a=actor(c.sessionId),guard=a.assertActive;const current={...a,assertActive:()=>{guard();if(c.signal.aborted)throw new ApiError('本次工具调用已取消',409);}};
    current.assertActive();const result=await invoke(current,p);current.assertActive();return {content:[{type:'text',text:JSON.stringify({operation:name,recorded:true})}],structuredContent:result as Record<string,unknown>};
  }});
  const confirm=(p:any)=>{if(p.confirmed!==true)throw new ApiError('此操作需要用户明确确认',422);};
  return [
    tool('start_research_review','用户确认评估日期后启动原研究复盘；保留原判断与固定证据。',object({originalResearchId:string,asOf:string,model:string,requestId:string,confirmed},['originalResearchId','asOf','requestId','confirmed']),async(a,p)=>{confirm(p);const {confirmed:_,...body}=p;return followups.review(a.owner,body,a.assertActive);}),
    tool('explain_research_result','针对用户的问题解释原研究，保存独立报告，不改写原结论。',object({originalResearchId:string,question:string,model:string,requestId:string},['originalResearchId','question','requestId']),async(a,p)=>{const {originalResearchId,...body}=p;return followups.explain(a.owner,originalResearchId,body,a.assertActive);}),
    tool('improve_research_strategy','用户明确要求改进后创建关联原研究的新草稿与对话，不自动发布。',object({originalResearchId:string,requestId:string,confirmed}),async(a,p)=>{confirm(p);return followups.improve(a.owner,p.originalResearchId,{requestId:p.requestId},a.assertActive);}),
    tool('list_observations','查看本人观察安排及固定版本，不返回后台凭据。',object({}),(a)=>({observations:observations.list(a.owner)})),
    tool('read_observation','读取本人观察及执行、投递历史。',object({id:string}),(a,p)=>{const value=observations.list(a.owner).find(o=>o.id===p.id);if(!value)throw new ApiError('观察不存在',404);return {observation:value,history:observations.history(a.owner,p.id)};}),
    tool('save_observation','仅在用户明确确认条件、版本和时点后创建或完整修改观察。修改携带id及expectedRevision；升级不改变旧任务。',object({id:string,schedule,confirmed},['schedule','confirmed']),async(a,p)=>{confirm(p);return observations.save(a.owner,p.schedule,p.id,a.assertActive);}),
    tool('set_observation_enabled','用户明确确认后暂停或恢复本人观察。保留版本和历史；expectedRevision防止覆盖他处修改。',object({id:string,enabled:{type:'boolean'},expectedRevision:string,requestId:string,confirmed}),async(a,p)=>{confirm(p);const old=observations.list(a.owner).find(o=>o.id===p.id);if(!old)throw new ApiError('观察不存在',404);return observations.save(a.owner,{versionId:old.versionId,input:old.input,model:old.model,time:old.time,frequency:old.frequency,origin:old.origin,enabled:p.enabled,expectedRevision:p.expectedRevision,requestId:p.requestId},p.id,a.assertActive);}),
    tool('upgrade_observation_version','用户明确选择新版本后升级观察，提供新版本输入；历史研究与投递保持原版本。',object({id:string,versionId:string,input:dictionary,expectedRevision:string,requestId:string,confirmed}),async(a,p)=>{confirm(p);const old=observations.list(a.owner).find(o=>o.id===p.id);if(!old)throw new ApiError('观察不存在',404);return observations.save(a.owner,{versionId:p.versionId,input:p.input,model:old.model,time:old.time,frequency:old.frequency,origin:old.origin,enabled:old.enabled,expectedRevision:p.expectedRevision,requestId:p.requestId},p.id,a.assertActive);}),
    tool('retry_observation_execution','用户确认后重试失败执行，复用其原快照；不补发错过时段。',object({tickId:string,requestId:string,confirmed}),async(a,p)=>{confirm(p);return observations.retryExecution(a.owner,p.tickId,p.requestId,a.assertActive);}),
    tool('retry_observation_delivery','只重试本人已完成研究的站内投递，不重跑模型。',object({tickId:string}),(a,p)=>observations.retry(a.owner,p.tickId)),
    tool('list_evaluations','查看本人历史回测任务，包含模式、进度与证据。',object({}),(a)=>({evaluations:evaluation.list(a.owner)})),
    tool('read_evaluation','读取本人回测及其固定数据/策略和实际状态。',object({id:string}),(a,p)=>evaluation.get(a.owner,p.id)),
    tool('prepare_backtest','根据用户所选版本、行业和假设准备回测；不启动模型、不占推荐额度。当前工具等待真实准备结束，不能声称严格历史资料已核验。',object({request:backtest}),async(a,p)=>{let report=await evaluation.preflight(a.owner,p.request,a.assertActive,credential);while(report.status==='preparing'){a.assertActive();await new Promise(r=>setTimeout(r,250));report=evaluation.preflightResult(a.owner,report.id);}return report;}),
    tool('read_backtest_preflight','读取本人预检进度、缺口和已固定的价格回测口径。',object({id:string}),(a,p)=>evaluation.preflightResult(a.owner,p.id)),
    tool('start_backtest','只有用户核对预检和成交假设并明确确认后，才启动后台回测。',object({preflightId:string,requestId:string,confirmed}),async(a,p)=>{confirm(p);return evaluation.start(a.owner,p.preflightId,p.requestId,a.assertActive);}),
    tool('cancel_backtest','用户要求停止时取消本人回测及活动的历史子研究。',object({id:string}),(a,p)=>evaluation.cancel(a.owner,p.id)),
  ];
}
