import {toolActivityText,toolIntent} from './tool-activity.js';
import {userClient} from './client.js';
import {ResearchQuestions} from '../research/questions.js';
import {projectionObserver} from './observer.js';
import {type BladeClient,type AgentSession} from '@blade-hq/agent-client';
import type {Store} from '../store.js';
import type {RunContext} from '../../shared/research.js';
import {ApiError} from '../store.js';
import type {V2Store} from '../v2-store.js';
import type {StrategyService} from '../strategies/service.js';
import type {MarketService} from '../market/service.js';
import type {ResearchService} from '../research/service.js';
import {Executions,type Execution} from '../research/executions.js';
import {createResearchSession} from './research-session.js';
import {executionFailure} from '../v2-session.js';
import {resolveModel} from './models.js';
import type {AppTool} from '../market/tools.js';
import type {ResearchActor} from '../research/service.js';

type Connection=Awaited<ReturnType<typeof createResearchSession>>&{deliveryAbort:AbortController};
export class ResearchRuntime {
  private applicationTools?: (actor:(sessionId:string)=>ResearchActor,credential:string,client:BladeClient)=>AppTool[];
  setApplicationTools(factory:(actor:(sessionId:string)=>ResearchActor,credential:string,client:BladeClient)=>AppTool[]){this.applicationTools=factory;}
  readonly questions:ResearchQuestions;
  readonly journal:Executions;private worker:string;private timer:ReturnType<typeof setInterval>|null=null;
  private wakeScheduled=false;
  private stopping=new Map<string,Promise<void>>();
  private working=new Map<string,Promise<void>>();private active=new Map<string,Connection>();private clients=new Map<string,{authorization:string;client:BladeClient}>();private closed=false;
  constructor(private store:Store,private auth:V2Store,private research:ResearchService,private strategies:StrategyService,private market:MarketService,private clientFactory?:(owner:string)=>BladeClient){this.questions=new ResearchQuestions(store,research);this.journal=new Executions(store,auth);this.worker=this.journal.workerId();}
  private client(owner:string){if(this.clientFactory)return this.clientFactory(owner);const authorization=this.auth.authorizationEpoch(owner),old=this.clients.get(owner);if(old?.authorization===authorization)return old.client;
    old?.client.hub.disposeAll();old?.client.hub.disconnect();const client=userClient(this.auth,owner);this.clients.set(owner,{authorization,client});return client;
  }
  async enqueue(owner:string,input:{versionId:string;strategyRevision?:string;input:Record<string,unknown>;model?:string;requestId:string;kind?:'research'|'trial'|'backtest'|'review'|'explanation'|'creation'},guard:()=>void=()=>{this.auth.actor(owner);},context:RunContext={}){
    guard();const authorization=this.auth.authorizationEpoch(owner),epoch=this.auth.epoch(owner),catalog=await this.client(owner).models.list();guard();
    if(authorization!==this.auth.authorizationEpoch(owner)||epoch!==this.auth.epoch(owner))throw new ApiError('授权已变化，请重新确认运行',409);
    const requested=input.model||this.auth.settings(owner).model||this.auth.global().defaultModel||catalog.default||'';
    const model=resolveModel(catalog,requested);
    const result=await this.research.create(owner,{...input,model},()=>{guard();if(authorization!==this.auth.authorizationEpoch(owner)||epoch!==this.auth.epoch(owner))throw new ApiError('授权已变化',401);},r=>{const execution=this.journal.create(owner,r);if(context.reuse)this.journal.save({...execution,...context.reuse});this.journal.event(r.id,'queued','queued','运行已接收，等待后台执行');},context);this.wake();return result;
  }
  private wake(){if(!this.timer||this.closed||this.wakeScheduled)return;this.wakeScheduled=true;queueMicrotask(()=>{this.wakeScheduled=false;if(!this.closed)this.pump();});}
  start(){if(this.timer)return;this.timer=setInterval(()=>this.pump(),1000);this.timer.unref();this.pump();}
  pump(){if(this.closed)return;for(const pending of this.journal.pending()){
    if(this.working.size>=this.auth.global().concurrency)break;if(this.working.has(pending.researchId))continue;
    const claimed=this.journal.claim(pending.researchId,this.worker);if(!claimed)continue;
    const task=this.execute(claimed).finally(()=>{this.working.delete(claimed.researchId);this.wake();});this.working.set(claimed.researchId,task);
  }}
  private guard(e:Execution){if(this.closed)throw new ApiError('服务正在恢复，研究保留在后台',503);this.journal.guard(e);const run=this.research.get(e.owner,e.researchId);if(!['queued','running'].includes(run.status))throw new ApiError('研究已经结束',409);if(this.journal.get(e.researchId).lease!==this.worker)throw new ApiError('研究已由其他进程接管',409);return run;}
  private checkExecution(e:Execution){const run=this.guard(e);if(Date.now()-Date.parse(run.started||e.created)>e.timeout*1000)throw new ApiError('研究超过本次冻结的运行时限',504);return run;}
  private async execute(initial:Execution){
    let e=initial,connection:Connection|undefined,heartbeat:ReturnType<typeof setInterval>|undefined,unsubscribe:(()=>void)|undefined,projection:ReturnType<typeof projectionObserver>|undefined;
    try{
      this.guard(e);const run=this.research.get(e.owner,e.researchId);
      if(e.phase==='creating'&&!run.sessionId&&!e.reuseSessionId)throw new ApiError('上次会话创建结果未确认，本次不重复创建。请查看 BA 会话后重新运行',409);
      if(!run.sessionId)e=this.journal.patch(e.researchId,this.worker,{phase:'creating'});
      heartbeat=setInterval(()=>{try{if(connection)this.checkExecution(e);this.journal.patch(e.researchId,this.worker,{leaseUntil:Date.now()+45000});}catch(error){if(connection){connection.deliveryAbort.abort(error);}}},10000);heartbeat.unref();
      const setupStarted=Date.now();connection={...await createResearchSession({client:this.client(e.owner),owner:e.owner,researchId:e.researchId,timeoutSeconds:e.timeout,providerId:e.providerId,capability:this.auth.decrypt(e.secret),marketCredential:this.auth.decrypt(e.marketSecret),assertActive:()=>this.guard(e),strategies:this.strategies,research:this.research,market:this.market,applicationTools:this.applicationTools,...(run.sessionId?{sessionId:run.sessionId}:e.reuseSessionId?{reuseSessionId:e.reuseSessionId,previousProviderId:e.previousProviderId}:{})}),deliveryAbort:new AbortController()};
      this.active.set(e.researchId,connection);this.guard(e);const session=connection.session;
      this.journal.event(e.researchId,'connected','connected',run.sessionId?'已恢复原研究会话与业务工具':'研究会话与业务工具已连接',{setupMs:Date.now()-setupStarted,queueMs:Math.max(0,setupStarted-Date.parse(e.created))});
      const record=(tool:any,phase:string)=>{try{this.guard(e);this.journal.event(e.researchId,`${tool.id}:${phase}`,'tool',toolActivityText(tool,phase),{id:tool.id,name:tool.name,intent:toolIntent(tool),status:tool.status||phase,durationMs:tool.duration_ms??null,projectedResultBytes:phase==='result'&&tool.result!==undefined?Buffer.byteLength(typeof tool.result==='string'?tool.result:JSON.stringify(tool.result)):null});}catch{}};
      session.on('toolCall',({toolCall})=>record(toolCall,'start'));session.on('toolResult',({toolCall})=>record(toolCall,'result'));
      session.on('error',({message})=>{try{this.guard(e);this.journal.event(e.researchId,'error:'+message,'error',executionFailure(new Error(message),'智能体运行'));}catch{}});
      const observe=()=>{try{this.guard(e);const current=this.research.get(e.owner,e.researchId),state=session.getState(),execution=this.journal.get(e.researchId),baseline=new Set(execution.baselineTurnIds||[]),fresh=state.turns.filter(t=>t.sequence>(execution.baselineSequence??0)&&!baseline.has(t.turn_id)),last=fresh.filter(t=>t.role==='assistant').at(-1);
        this.questions.capture(e.owner,e.researchId,fresh,()=>this.guard(e));
        for(const question of this.questions.list(e.owner,e.researchId).filter(q=>q.state==='pending'))this.journal.event(e.researchId,'question:'+question.toolCallId,'question','等待你补充或确认，提交回答后继续本轮研究');
        if(e.prepared&&fresh.length&&!state.isStreaming&&['completed','failed','interrupted'].includes(state.status||'')&&(last||state.status!=='completed')){
          const insufficient=current.delivery?.outcome==='insufficient_data';
          this.research.terminate(e.owner,e.researchId,state.status==='completed'&&current.delivery&&!insufficient?'completed':'failed',state.status==='completed'?(insufficient?'本次关键资料不足，未完成研究':current.delivery?null:'智能体已结束，但未保存正式结果'):executionFailure(new Error(state.errorMessage||'智能体执行未完成'),'智能体运行'));
        }
      }catch{}};
      projection=projectionObserver(observe);unsubscribe=session.subscribe(projection.schedule);session.on('chatEnd',projection.flush);
      e=this.journal.get(e.researchId);
      if(!e.prepared){
        const current=this.research.get(e.owner,e.researchId);
        const prepared={requestId:crypto.randomUUID(),content:current.kind==='creation'?String(current.input.message):'请根据已经确认的策略和研究输入完成本次研究，发布进展、保存产物并正式提交结果。',options:{mode:'executing',model:current.model,contextAttachments:[{id:'research-input',label:'本轮策略与研究资料',content:'以下为当前用户的应用资料，策略文件包、历史截点及交付映射应按所声明的任务类型理解。',data:{kind:current.kind,researchId:current.id,strategyVersionId:current.strategyVersionId,strategyRevision:current.strategyRevision,strategyHash:current.strategyHash,input:current.input,backtestUniverse:current.backtestUniverse||null,dataMode:current.dataMode||null,historyPolicy:current.dataMode==='snapshot-price'?'用户已确认当前行业股票池历史价格回测；研究范围以 backtestUniverse 为准，不使用策略输入中默认的行业或证券范围。只交付该日信号表，不自行核算收益；历史成员退出、财务更正与公司行动完整性不作为本模式的全局准入条件。固定使用冻结数据中 baostock 的日K和日历，按 cutoff 限制价格日期。行业为当前快照而非历史成员，不声明严格PIT；输出字段映射指定的信号表；提交时用 decisionArtifact 明确引用该表的 id 和 revision，标题只用于展示。':null,cutoff:current.cutoff||null,datasetIds:current.datasetIds||[],decisionTable:current.decisionTable||null,signalLimits:current.signalLimits||[],explanation:current.explanation||null,creationOrigin:current.creationOrigin||null,review:current.review||null}}]}};
        e=this.journal.patch(e.researchId,this.worker,{prepared,phase:'connected',baselineTurnIds:session.getState().turns.map(t=>t.turn_id),baselineSequence:session.getState().turns.reduce((n,t)=>Math.max(n,t.sequence),0)});
      }
      if(e.receipt?.status!=='accepted'){
        const previous=e.phase==='dispatching'||!!run.sessionId;
        let receipt=previous?await session.getDelivery(e.prepared!.requestId):null;this.guard(e);
        if(!receipt||receipt.status==='not_found'){
          e=this.journal.patch(e.researchId,this.worker,{phase:'dispatching'});receipt=await session.send(e.prepared!.content,{...e.prepared!.options,requestId:e.prepared!.requestId,signal:connection.deliveryAbort.signal});this.guard(e);
        }
        e=this.journal.patch(e.researchId,this.worker,{receipt,phase:'running'});
        this.journal.event(e.researchId,'dispatch:'+e.prepared!.requestId,'dispatch',receipt.status==='accepted'?'后台执行已接收':'发送确认未明确，正在核对原请求，不创建重复任务');
        if(receipt.status==='rejected')throw new ApiError('后台执行拒绝了本次请求',409);
      }
      while(!this.closed){
        const current=this.research.get(e.owner,e.researchId);if(!['queued','running'].includes(current.status))break;
        this.checkExecution(e);
        e=this.journal.get(e.researchId);if(e.receipt?.status!=='accepted'&&e.prepared){const receipt=await session.getDelivery(e.prepared.requestId);e=this.journal.patch(e.researchId,this.worker,{receipt});if(receipt.status==='rejected')throw new ApiError('后台执行被拒绝',409);}
        observe();await new Promise(r=>setTimeout(r,500));
      }
      if(!this.closed){const current=this.research.get(e.owner,e.researchId);this.journal.patch(e.researchId,this.worker,{phase:'ended'});this.journal.event(e.researchId,'ended','ended',current.error||'本次执行已结束');}
    }catch(error){if(!this.closed){
      const ended=this.research.terminate(e.owner,e.researchId,'failed',executionFailure(error,'后台研究'));
      if(ended.status==='failed'){
        this.journal.event(e.researchId,'failed','failed',executionFailure(error,'后台研究'));
        try{if(connection)await this.stop(e,connection.session);}catch{}
      }
      try{this.journal.patch(e.researchId,this.worker,{phase:'ended'});}catch{}
    }}
    finally{projection?.dispose();clearInterval(heartbeat);await this.stopping.get(e.researchId);unsubscribe?.();connection?.dispose();this.active.delete(e.researchId);try{this.journal.patch(e.researchId,this.worker,{lease:null,leaseUntil:0});}catch{}}
  }
  private requestStop(id:string,action:()=>Promise<void>){if(this.stopping.has(id))return;const pending=Promise.resolve().then(action).catch(()=>{try{this.journal.event(id,'stop-unconfirmed','stop','停止请求未确认；业务工具已失效，未重复发送');}catch{}});this.stopping.set(id,pending);void pending.finally(()=>this.stopping.delete(id));}
  private async stop(e:Execution,session:AgentSession){let stop:Record<string,unknown>;try{stop=await session.stop();}catch{stop={status:'unknown'};}const current=this.journal.get(e.researchId);this.journal.save({...current,stop});this.journal.event(e.researchId,'stop','stop','已请求停止 BA 执行；停止回执单独保存',stop);}
  async answer(owner:string,id:string,b:any,guard:()=>void=()=>{this.auth.actor(owner);}){
    guard();this.research.get(owner,id);const e=this.journal.get(id);this.journal.guard(e);const pending=this.questions.list(owner,id).find(q=>q.toolCallId===b?.toolCallId);if(pending?.state==='pending'&&!this.active.has(id))throw new ApiError('会话正在恢复，请稍后再提交回答',409);
    return this.questions.answer(owner,id,b,()=>{guard();this.journal.guard(e);},async(toolId,answer,text)=>{this.guard(e);const connection=this.active.get(id);if(!connection)throw new ApiError('研究会话正在恢复',409);if(this.research.get(owner,id).status!=='running')throw new ApiError('本轮已经结束',409);return connection.session.send(text,{requestId:b.requestId,signal:connection.deliveryAbort.signal,mode:'executing',askUserAnswer:{tool_call_id:toolId,...answer,answer:text}});});
  }
  cancel(owner:string,id:string){
    const before=this.research.get(owner,id);if(!['queued','running'].includes(before.status))return before;
    const result=this.research.cancel(owner,id),e=this.journal.get(id),connection=this.active.get(id);
    if(connection)this.requestStop(id,()=>{
      // Start the BA stop before aborting the local wait. The provider stays
      // owned by execute() until that stop settles; disposal is not a BA receipt.
      const stopping=this.stop(e,connection.session);connection.deliveryAbort.abort(new Error('研究已取消，原请求保留待核对'));return stopping;
    });
    else if(result.sessionId)this.requestStop(id,()=>this.client(owner).hub.connect(result.sessionId!).then(async session=>{await this.stop(e,session);session.dispose();}));
    return result;
  }
  async close(){
    this.closed=true;if(this.timer)clearInterval(this.timer);
    // Keep the journal open while interrupted waits release their leases. Only
    // local waits stop here; providers/sessions wait for explicit stops in finally.
    for(const connection of this.active.values())connection.deliveryAbort.abort(new Error('服务正在关闭，原研究保留待恢复'));
    await Promise.allSettled(this.working.values());await Promise.allSettled(this.stopping.values());
    for(const {client} of this.clients.values()){client.hub.disposeAll();client.hub.disconnect();}this.clients.clear();
  }
}
