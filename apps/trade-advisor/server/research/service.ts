import {createHash,randomUUID} from 'node:crypto';
import {ApiError,type Store} from '../store.js';
import {stable} from '../market/contracts.js';
import {validateSchema,signalLimits} from '../strategies/schema.js';
import type {StrategyService} from '../strategies/service.js';
import type {ArtifactBlock,ArtifactRevision,Research,ResearchMessage,RunContext} from '../../shared/research.js';
import {ResearchQuota} from './quota.js';
import {ArtifactFiles} from '../artifacts/files.js';

export type ResearchActor={owner:string;researchId:string;sessionId:string;assertActive:()=>void};
type Delivery=NonNullable<Research['delivery']>;
const now=()=>new Date().toISOString();
const digest=(v:unknown)=>createHash('sha256').update(stable(v)).digest('hex');
const text=(v:string,max=64000)=>{if(typeof v!=='string'||!v.trim()||v.length>max)throw new ApiError('内容为空或超出长度限制',422);};

/** Persistence and ownership only; the agent owns the method and execution order. */
export class ResearchService {
  readonly quota:ResearchQuota;
  readonly files:ArtifactFiles;
  constructor(private store:Store,private strategies:StrategyService){
    this.quota=new ResearchQuota(store);
    this.files=new ArtifactFiles(store);
    store.db.exec(`CREATE TABLE IF NOT EXISTS research_runs(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS research_runs_owner ON research_runs(owner);
      CREATE TABLE IF NOT EXISTS research_messages(research_id TEXT NOT NULL REFERENCES research_runs(id) ON DELETE CASCADE,sequence INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(research_id,sequence));
      CREATE TABLE IF NOT EXISTS research_artifacts(id TEXT PRIMARY KEY,research_id TEXT NOT NULL REFERENCES research_runs(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS research_artifact_revisions(artifact_id TEXT NOT NULL REFERENCES research_artifacts(id) ON DELETE CASCADE,revision INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(artifact_id,revision));
      CREATE TABLE IF NOT EXISTS research_write_receipts(owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,request_id TEXT NOT NULL,digest TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(owner,request_id));`);
  }
  private user(owner:string){const u=this.store.user(owner);if(!u||u.disabled)throw new ApiError('账号不可用',401);}
  get(owner:string,id:string):Research{this.user(owner);const row=this.store.db.prepare('SELECT body FROM research_runs WHERE id=? AND owner=?').get(id,owner) as any;if(!row)throw new ApiError('研究不存在',404);return JSON.parse(row.body);}
  list(owner:string):Research[]{this.user(owner);return this.store.db.prepare('SELECT body FROM research_runs WHERE owner=? ORDER BY rowid DESC').all(owner).map((r:any)=>JSON.parse(r.body));}
  private put(r:Research){this.store.db.prepare('UPDATE research_runs SET body=? WHERE id=?').run(JSON.stringify(r),r.id);}
  private write<T>(owner:string,key:string,input:unknown,guard:()=>void,fn:()=>T):T{
    if(typeof key!=='string'||! /^[a-zA-Z0-9_.:-]{8,160}$/.test(key))throw new ApiError('写入需要有效请求标识',422);
    const scope=(input as {research?:unknown}).research,receiptKey=typeof scope==='string'?scope+':'+key:key;
    this.user(owner);guard();const hash=digest(input);this.store.db.exec('BEGIN IMMEDIATE');
    try{const old=this.store.db.prepare('SELECT * FROM research_write_receipts WHERE owner=? AND request_id=?').get(owner,receiptKey) as any;
      if(old){if(old.digest!==hash)throw new ApiError('请求标识已用于其他内容',409);this.store.db.exec('COMMIT');return JSON.parse(old.result);}
      const result=fn();guard();this.store.db.prepare('INSERT INTO research_write_receipts VALUES(?,?,?,?)').run(owner,receiptKey,hash,JSON.stringify(result));this.store.db.exec('COMMIT');return result;
    }catch(e){this.store.db.exec('ROLLBACK');throw e;}
  }
  async create(owner:string,input:{versionId:string;strategyRevision?:string;input:Record<string,unknown>;model:string;requestId:string;kind?:Research['kind']},guard:()=>void=()=>this.user(owner),created?:(run:Research)=>void,context:RunContext={}){
    this.user(owner);guard();text(input.model,200);const snapshot=await this.strategies.get(owner,input.versionId,input.strategyRevision);
    const kind=input.kind||'research';if(!['research','trial','backtest','review','explanation','creation'].includes(kind))throw new ApiError('研究类型无效',422);
    if(snapshot.version===null&&!['trial','creation'].includes(kind)&&!(kind==='explanation'&&context.explanation))throw new ApiError('请选择已发布策略版本',422);
    const parameters=await validateSchema(kind==='creation'?{type:'object',properties:{message:{type:'string',minLength:1,maxLength:8000},conversationId:{type:'string'},history:{type:'array',maxItems:20,items:{type:'object',properties:{role:{enum:['user','assistant']},text:{type:'string',maxLength:3000}},required:['role','text'],additionalProperties:false}}},required:['message','conversationId'],additionalProperties:false}:snapshot.manifest.inputSchema,structuredClone(input.input));guard();
    return this.write(owner,input.requestId,{op:'create',kind,version:snapshot.id,...(input.strategyRevision?{revision:snapshot.revision}:{}),input:parameters,model:input.model,context},guard,()=>{
      const stamp=now();const r:Research={id:randomUUID(),kind,status:'queued',strategyVersionId:snapshot.id,strategyName:snapshot.manifest.name,strategyVersion:snapshot.version!,strategyRevision:snapshot.revision,strategyHash:snapshot.hash,input:parameters,model:input.model,sessionId:null,delivery:null,created:stamp,started:null,updated:stamp,error:null};
      if(kind!=='creation'){const limits=signalLimits(snapshot.manifest.inputSchema,parameters);if(limits.length)r.signalLimits=limits;}
      const history=context.history;if(history){if(kind!=='backtest'||!Number.isFinite(Date.parse(history.cutoff))||!history.datasetIds.length)throw new ApiError('历史研究资料上下文无效',422);for(const id of history.datasetIds)this.dataset(owner,id);Object.assign(r,history);}if(context.review){if(kind!=='review')throw new ApiError('复盘任务类型不符',422);const original=this.get(owner,context.review.originalResearchId);if(original.status!=='completed'||original.strategyVersionId!==snapshot.id||original.strategyHash!==snapshot.hash||stable(original.input)!==stable(parameters))throw new ApiError('原研究或策略版本不符',422);r.review=context.review;}
      if(context.explanation){const original=this.get(owner,context.explanation.originalResearchId);text(context.explanation.question,4000);if(kind!=='explanation'||['queued','running'].includes(original.status)||original.kind==='creation'||original.strategyVersionId!==snapshot.id||original.strategyHash!==snapshot.hash||stable(original.input)!==stable(parameters))throw new ApiError('解释来源或版本不符',422);r.explanation={...structuredClone(context.explanation),discussionIds:this.list(owner).filter(previous=>previous.explanation?.originalResearchId===original.id&&!['queued','running'].includes(previous.status)).reverse().map(previous=>previous.id)};}
      if(context.creationOrigin){const original=this.get(owner,context.creationOrigin.originalResearchId);if(kind!=='creation'||original.status!=='completed'||!original.delivery)throw new ApiError('改进来源研究无效',422);r.creationOrigin=structuredClone(context.creationOrigin);}
      if(context.observation){const original=this.get(owner,context.observation.originalResearchId);if(kind!=='research'||original.status!=='completed'||!original.delivery)throw new ApiError('观察来源研究无效',422);r.observation=structuredClone(context.observation);}
      this.store.db.prepare('INSERT INTO research_runs VALUES(?,?,?)').run(r.id,owner,JSON.stringify(r));if(kind==='research')this.quota.reserve(owner,r.id);created?.(r);return r;
    });
  }
  recordUserAnswer(owner:string,id:string,toolId:string,answerText:string,answer:unknown){
    this.get(owner,id);return this.write(owner,'user-answer:'+digest({id,toolId}),{op:'user_answer',research:id,toolId,answer},()=>this.user(owner),()=>{const sequence=(this.store.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 n FROM research_messages WHERE research_id=?').get(id) as any).n;const message:ResearchMessage={id:randomUUID(),sequence,kind:'user',text:answerText,blocks:[],created:now()};this.store.db.prepare('INSERT INTO research_messages VALUES(?,?,?)').run(id,sequence,JSON.stringify(message));return message;});
  }
  async trials(owner:string,strategyId:string){await this.strategies.get(owner,strategyId);return this.list(owner).filter(r=>r.kind==='trial'&&r.strategyVersionId===strategyId);}
  /** Only the SDK host binds an actual BA session. */
  bind(owner:string,id:string,sessionId:string){text(sessionId,200);const r=this.get(owner,id);if(r.status!=='queued'){
    if(r.status==='running'&&r.sessionId===sessionId)return r;throw new ApiError('研究已启动或结束',409);
  }r.sessionId=sessionId;r.status='running';r.started=r.updated=now();this.put(r);return r;}
  private active(actor:ResearchActor){actor.assertActive();const r=this.get(actor.owner,actor.researchId);if(r.status!=='running'||!r.sessionId||r.sessionId!==actor.sessionId)throw new ApiError('研究会话已结束或不匹配',409);return r;}
  assertSession(actor:ResearchActor){this.active(actor);}
  recentMessages(owner:string,id:string){this.get(owner,id);return this.store.db.prepare('SELECT body FROM research_messages WHERE research_id=? ORDER BY sequence DESC LIMIT 5').all(id).map((r:any)=>{const m:ResearchMessage=JSON.parse(r.body);return {sequence:m.sequence,text:m.text.slice(0,1200),created:m.created,kind:m.kind};}).reverse();}
  messages(owner:string,id:string,after=0):ResearchMessage[]{this.get(owner,id);if(!Number.isSafeInteger(after)||after<0)throw new ApiError('消息序号无效',422);return this.store.db.prepare('SELECT body FROM research_messages WHERE research_id=? AND sequence>? ORDER BY sequence LIMIT 200').all(id,after).map((r:any)=>JSON.parse(r.body));}
  artifact(owner:string,researchId:string,id:string,revision:number):ArtifactRevision{this.get(owner,researchId);const r=this.store.db.prepare('SELECT v.body FROM research_artifact_revisions v JOIN research_artifacts a ON a.id=v.artifact_id WHERE a.id=? AND a.research_id=? AND v.revision=?').get(id,researchId,revision) as any;if(!r)throw new ApiError('产物版本不存在',404);return JSON.parse(r.body);}
  private dataset(owner:string,id:string){const table=this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_datasets'").get();if(!table||!this.store.db.prepare('SELECT 1 FROM research_datasets WHERE id=? AND owner=?').get(id,owner))throw new ApiError('数据证据不存在',404);}
  private blocks(owner:string,id:string,blocks:ArtifactBlock[]){
    if(!Array.isArray(blocks)||blocks.length>40||Buffer.byteLength(JSON.stringify(blocks))>512*1024)throw new ApiError('结构化内容过多',422);
    for(const b of blocks){if(!b||typeof b!=='object')throw new ApiError('内容块无效',422);
      if(b.type==='artifact')this.artifact(owner,id,b.artifactId,b.revision);
      else if(b.type==='file'){const saved=this.files.metadata(owner,id,b.fileId);if(stable(saved)!==stable(b))throw new ApiError('文件元数据与保存的私有文件不符',422);}
      else if(b.type==='choices'){text(b.question,4000);if(typeof b.multiple!=='boolean'||!Array.isArray(b.options)||!b.options.length||b.options.length>12||b.options.some(v=>typeof v!=='string'||!v.trim()||v.length>500))throw new ApiError('澄清选项无效',422);}
      else if(b.type==='markdown')text(b.text,512000);
      else if(b.type==='table'){if(!Array.isArray(b.columns)||!b.columns.length||!Array.isArray(b.rows)||b.columns.some(c=>!c||typeof c.key!=='string'||typeof c.label!=='string')||b.rows.some(r=>!r||Array.isArray(r)||typeof r!=='object'))throw new ApiError('表格内容无效',422);}
      else if(b.type==='chart'){if(!['line','bar'].includes(b.chart)||typeof b.x!=='string'||!Array.isArray(b.series)||!b.series.length||b.series.some(s=>!s||typeof s.key!=='string'||typeof s.label!=='string')||!Array.isArray(b.rows)||b.rows.some(r=>!r||Array.isArray(r)||typeof r!=='object'))throw new ApiError('图表内容无效',422);}
      else throw new ApiError('不支持的内容块',422);
    }
  }
  message(actor:ResearchActor,input:{kind:ResearchMessage['kind'];text:string;blocks:ArtifactBlock[];requestId:string}){
    this.active(actor);text(input.text);if(!['progress','finding','question','delivery','reply'].includes(input.kind))throw new ApiError('消息类型无效',422);
    return this.write(actor.owner,input.requestId,{...input,op:'message',research:actor.researchId},()=>{this.active(actor);},()=>{
      this.blocks(actor.owner,actor.researchId,input.blocks);const sequence=(this.store.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 n FROM research_messages WHERE research_id=?').get(actor.researchId) as any).n;
      const m:ResearchMessage={id:randomUUID(),sequence,kind:input.kind,text:input.text,blocks:input.blocks,created:now()};this.store.db.prepare('INSERT INTO research_messages VALUES(?,?,?)').run(actor.researchId,sequence,JSON.stringify(m));return m;
    });
  }
  saveArtifact(actor:ResearchActor,input:{id?:string;expectedRevision?:number;title:string;content:ArtifactBlock;datasetIds:string[];requestId:string}){
    this.active(actor);text(input.title,200);if(!input.content||!['markdown','table','chart','file'].includes(input.content.type))throw new ApiError('产物须为报告、表格、图表或已保存文件',422);
    return this.write(actor.owner,input.requestId,{...input,op:'artifact',research:actor.researchId},()=>{this.active(actor);},()=>{
      this.blocks(actor.owner,actor.researchId,[input.content]);if(!Array.isArray(input.datasetIds)||input.datasetIds.length>200)throw new ApiError('证据列表无效',422);for(const id of input.datasetIds)this.dataset(actor.owner,id);
      const id=input.id||randomUUID();let revision=1;
      if(input.id){const old=this.store.db.prepare('SELECT MAX(v.revision) n FROM research_artifact_revisions v JOIN research_artifacts a ON a.id=v.artifact_id WHERE a.id=? AND a.research_id=?').get(id,actor.researchId) as any;
        if(!old.n)throw new ApiError('产物不存在',404);if(old.n!==input.expectedRevision)throw new ApiError('产物已更新，请读取最新版本',409);revision=old.n+1;
      }else this.store.db.prepare('INSERT INTO research_artifacts VALUES(?,?)').run(id,actor.researchId);
      const artifact:ArtifactRevision={id,revision,kind:input.content.type as ArtifactRevision['kind'],title:input.title,content:input.content,datasetIds:input.datasetIds,created:now()};
      this.store.db.prepare('INSERT INTO research_artifact_revisions VALUES(?,?,?)').run(id,revision,JSON.stringify(artifact));return artifact;
    });
  }
  submit(actor:ResearchActor,input:Delivery&{requestId:string}){
    this.active(actor);text(input.summary);if(!['recommendations','no_recommendation','insufficient_data','analysis','strategy_updated','discussion'].includes(input.outcome)||!Array.isArray(input.artifacts)||input.artifacts.length>40||!Array.isArray(input.datasetIds)||input.datasetIds.length>200)throw new ApiError('交付内容无效',422);
    return this.write(actor.owner,input.requestId,{...input,op:'submit',research:actor.researchId},()=>{this.active(actor);},()=>{
      const r=this.active(actor);if(r.delivery)throw new ApiError('已保存正式交付，请开启新的研究',409);
      for(const a of input.artifacts){if(!a||typeof a.id!=='string'||!Number.isSafeInteger(a.revision)||a.revision<1)throw new ApiError('产物引用无效',422);this.artifact(actor.owner,r.id,a.id,a.revision);}for(const id of input.datasetIds)this.dataset(actor.owner,id);
      const selected=input.decisionArtifact;
      if(selected&&(!input.artifacts.some(a=>a.id===selected.id&&a.revision===selected.revision)||!Number.isSafeInteger(selected.revision)))throw new ApiError('信号表必须引用本次交付 artifacts 中的固定版本',422);
      if(r.kind==='backtest'&&r.decisionTable&&!['no_recommendation','insufficient_data'].includes(input.outcome)&&!selected)throw new ApiError('历史研究需以 decisionArtifact 指定信号表的 id 与 revision；标题不作为映射依据。请修正后重新提交。',422);
      if(r.signalLimits?.length&&input.outcome==='recommendations'&&!selected)throw new ApiError('策略声明了信号上限，请用decisionArtifact指定最终动作表',422);
      if(selected){
        const table=this.artifact(actor.owner,r.id,selected.id,selected.revision);if(table.content.type!=='table')throw new ApiError('信号产物必须为表格',422);
        if(r.kind==='backtest'&&r.decisionTable){
          const seen=new Set<string>(),mapping=r.decisionTable;
          if(!table.content.columns.some(c=>c.key===mapping.codeField)||!table.content.columns.some(c=>c.key===mapping.actionField))throw new ApiError('信号表缺少本次确认的证券与动作字段',422);
          for(const row of table.content.rows){const code=row[mapping.codeField],action=row[mapping.actionField];if(typeof code!=='string'||!/^\d{6}\.(SH|SZ)$/.test(code)||!['buy','observe','avoid','sell'].includes(String(action)))throw new ApiError('信号表证券代码或动作无效，请修正后提交',422);if(seen.has(code))throw new ApiError('信号表存在重复证券，请合并后提交',422);seen.add(code);if(r.backtestUniverse&&!r.backtestUniverse.codes.includes(code))throw new ApiError('信号表包含冻结行业范围之外的证券',422);if(input.outcome==='no_recommendation'&&['buy','sell'].includes(String(action)))throw new ApiError('无推荐结果不能包含买卖信号',422);}
        }
        for(const rule of r.signalLimits||[]){const count=table.content.rows.filter(row=>row[r.decisionTable?.actionField||'action']===rule.action).length;if(count>rule.limit)throw new ApiError(`信号表${rule.action}共${count}条，超过策略冻结参数${rule.parameter}=${rule.limit}；请将未入选项改为observe或移至独立分析表，再重新提交。`,422);}
      }
      const {requestId:_,...delivery}=input;r.delivery=delivery;r.updated=now();this.put(r);return {researchId:r.id,delivery};
    });
  }
  /** Trusted worker termination also settles disabled/revoked accounts; browser reads remain authenticated. */
  terminate(owner:string,id:string,status:'completed'|'failed'|'canceled',error:string|null){
    this.store.db.exec('BEGIN IMMEDIATE');try{const row=this.store.db.prepare('SELECT body FROM research_runs WHERE id=? AND owner=?').get(id,owner) as any;if(!row)throw new ApiError('研究不存在',404);const r:Research=JSON.parse(row.body);
      if(!['completed','failed','canceled'].includes(r.status)){r.status=status;r.error=error;r.updated=now();this.put(r);this.quota.settle(id,status);}this.store.db.exec('COMMIT');return r;
    }catch(e){this.store.db.exec('ROLLBACK');throw e;}
  }
  finish(owner:string,id:string,error?:string){const r=this.get(owner,id);return this.terminate(owner,id,error||!r.delivery?'failed':'completed',error||(!r.delivery?'智能体已结束，但未保存正式结果':null));}
  cancel(owner:string,id:string){this.get(owner,id);return this.terminate(owner,id,'canceled',null);}
}
