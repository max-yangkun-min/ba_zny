import {ApiError} from '../store.js';
import type {ResearchService} from './service.js';
import type {ResearchRuntime} from '../ba/runtime.js';
import type {StrategyService} from '../strategies/service.js';
import type {CreationConversations} from '../strategies/conversations.js';

/** New work references immutable original evidence; it never updates the original run. */
export class ResearchFollowups {
  constructor(private research:ResearchService,private runtime:ResearchRuntime,private strategies:StrategyService,private conversations:CreationConversations){}
  private original(owner:string,id:string){
    if(typeof id!=='string'||!id)throw new ApiError('请选择原研究',422);
    const original=this.research.get(owner,id);
    if(original.kind!=='research'||original.status!=='completed'||!original.delivery||!original.strategyVersionId)throw new ApiError('请选择已完成的正式研究',422);
    return original;
  }
  private request(b:any,keys:string[]){
    if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!keys.includes(k))||typeof b.requestId!=='string'||! /^[a-zA-Z0-9_.:-]{8,100}$/.test(b.requestId))throw new ApiError('请求字段或请求标识无效',422);
  }
  async explain(owner:string,id:string,b:any,guard:()=>void){
    guard();this.request(b,['question','model','requestId']);
    if(typeof b.question!=='string'||!b.question.trim()||b.question.length>4000)throw new ApiError('请输入需要解释的问题',422);
    const original=this.research.get(owner,id);
    if(['queued','running'].includes(original.status)||original.kind==='creation'||!original.strategyVersionId)throw new ApiError('请等待本轮研究结束后再追问',422);
    return this.runtime.enqueue(owner,{versionId:original.strategyVersionId,strategyRevision:original.strategyRevision,input:original.input,model:b.model,kind:'explanation',requestId:b.requestId},guard,{explanation:{originalResearchId:id,question:b.question}});
  }
  async retry(owner:string,id:string,b:any,guard:()=>void){
    guard();this.request(b,['input','model','requestId']);const original=this.research.get(owner,id);
    if(!['research','trial'].includes(original.kind)||['queued','running'].includes(original.status)||!original.strategyVersionId)throw new ApiError('请选择已结束的研究或试跑',422);
    return this.runtime.enqueue(owner,{versionId:original.strategyVersionId,strategyRevision:original.strategyRevision,input:b.input===undefined?original.input:b.input,model:b.model||original.model,kind:original.kind as 'research'|'trial',requestId:b.requestId},guard,original.observation?{observation:original.observation}:{});
  }
  async review(owner:string,b:any,guard:()=>void){
    guard();this.request(b,['originalResearchId','asOf','model','requestId']);
    if(typeof b.asOf!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(b.asOf)||!Number.isFinite(Date.parse(b.asOf))||new Date(b.asOf).toISOString().slice(0,10)!==b.asOf)throw new ApiError('请选择有效评估日期',422);
    const original=this.original(owner,b.originalResearchId),today=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'});
    if(b.asOf<new Date(original.created).toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'})||b.asOf>today)throw new ApiError('评估日期应在原研究之后且不晚于今天',422);
    return this.runtime.enqueue(owner,{versionId:original.strategyVersionId!,input:original.input,model:b.model,kind:'review',requestId:b.requestId},guard,{review:{originalResearchId:original.id,asOf:b.asOf}});
  }
  async improve(owner:string,id:string,b:any,guard:()=>void){
    guard();this.request(b,['requestId']);const original=this.original(owner,id);
    const draft=await this.strategies.editVersion(owner,original.strategyVersionId!,'improve:'+b.requestId,guard);guard();
    return this.conversations.open(owner,{draftId:draft.id,originalResearchId:id,requestId:b.requestId},guard);
  }
}
