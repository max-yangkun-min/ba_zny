import {randomUUID,createHash} from 'node:crypto';
import type {Store} from '../store.js';
import {ApiError} from '../store.js';
import type {V2Store} from '../v2-store.js';
import type {StrategyService} from './service.js';
import type {ResearchService} from '../research/service.js';
import type {ResearchRuntime} from '../ba/runtime.js';
import {stable} from '../market/contracts.js';
export class CreationConversations {
  constructor(private store:Store,private auth:V2Store,private strategies:StrategyService,private research:ResearchService,private runtime:ResearchRuntime){
    store.db.exec(`CREATE TABLE IF NOT EXISTS research_conversations(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,draft_id TEXT NOT NULL REFERENCES research_strategy_packages(id) ON DELETE CASCADE,created TEXT NOT NULL,request_id TEXT NOT NULL,digest TEXT,UNIQUE(owner,request_id));
    CREATE TABLE IF NOT EXISTS research_conversation_turns(conversation_id TEXT NOT NULL REFERENCES research_conversations(id) ON DELETE CASCADE,sequence INTEGER NOT NULL,request_id TEXT NOT NULL,digest TEXT NOT NULL,message TEXT NOT NULL,model TEXT NOT NULL,run_id TEXT REFERENCES research_runs(id) ON DELETE SET NULL,state TEXT NOT NULL,error TEXT,PRIMARY KEY(conversation_id,sequence),UNIQUE(conversation_id,request_id));`);
    store.db.exec('CREATE TABLE IF NOT EXISTS research_conversation_origins(conversation_id TEXT PRIMARY KEY REFERENCES research_conversations(id) ON DELETE CASCADE,research_id TEXT NOT NULL REFERENCES research_runs(id))');
    if(!(store.db.prepare('PRAGMA table_info(research_conversations)').all() as any[]).some(c=>c.name==='digest'))store.db.exec('ALTER TABLE research_conversations ADD COLUMN digest TEXT');
  }
  private row(owner:string,id:string){this.auth.actor(owner);const row=this.store.db.prepare('SELECT * FROM research_conversations WHERE id=? AND owner=?').get(id,owner) as any;if(!row)throw new ApiError('创作对话不存在',404);return row;}
  list(owner:string){this.auth.actor(owner);return this.store.db.prepare('SELECT id,draft_id draftId,created FROM research_conversations WHERE owner=? ORDER BY created DESC LIMIT 100').all(owner);}
  async open(owner:string,b:any,guard:()=>void=()=>{this.auth.actor(owner);}){
    guard();if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['draftId','intent','requestId','originalResearchId'].includes(k))||typeof b.requestId!=='string'||! /^[a-zA-Z0-9_.:-]{8,100}$/.test(b.requestId))throw new ApiError('创作请求无效',422);
    if(b.draftId!==undefined&&(typeof b.draftId!=='string'||!b.draftId)||b.intent!==undefined&&typeof b.intent!=='string')throw new ApiError('创作意图和草稿标识格式无效',422);
    if(b.originalResearchId!==undefined){if(typeof b.originalResearchId!=='string'||!b.originalResearchId)throw new ApiError('原研究标识无效',422);const original=this.research.get(owner,b.originalResearchId);if(original.status!=='completed'||!original.delivery)throw new ApiError('请选择已完成的原研究',422);}
    const fingerprint=createHash('sha256').update(stable({draftId:b.draftId||null,intent:b.intent||null,...(b.originalResearchId?{originalResearchId:b.originalResearchId}:{})})).digest('hex');
    const old=this.store.db.prepare('SELECT * FROM research_conversations WHERE owner=? AND request_id=?').get(owner,b.requestId) as any;if(old){if(old.digest!==fingerprint)throw new ApiError('请求标识已用于其他创作意图或草稿',409);if(b.originalResearchId)this.store.db.prepare('INSERT OR IGNORE INTO research_conversation_origins VALUES(?,?)').run(old.id,b.originalResearchId);return {id:old.id,draftId:old.draft_id};}
    let draftId=b.draftId;
    if(!draftId){if(typeof b.intent!=='string'||!b.intent.trim()||b.intent.length>8000)throw new ApiError('请先描述策略意图',422);const manifest={format:1,name:'我的研究策略',description:b.intent.slice(0,240),conditions:[],dataRequirements:[],flow:[],inputSchema:{type:'object',properties:{},additionalProperties:false},deliveries:['markdown']};const draft=await this.strategies.save(owner,{files:[{path:'SKILL.md',content:'# 我的研究策略\n\n## 用户目标\n'+b.intent+'\n\n研究条件与方法待在创作对话中确认。'},{path:'strategy.json',content:JSON.stringify(manifest,null,2)}],requestId:'creation-draft:'+b.requestId},guard);draftId=draft.id;}
    const draft=await this.strategies.get(owner,draftId);if(draft.source==='builtin'||draft.version!==null)throw new ApiError('请先创建私有草稿副本',409);guard();
    const id=randomUUID();this.store.db.prepare('INSERT OR IGNORE INTO research_conversations VALUES(?,?,?,?,?,?)').run(id,owner,draftId,new Date().toISOString(),b.requestId,fingerprint);const saved=this.store.db.prepare('SELECT id,draft_id draftId,digest FROM research_conversations WHERE owner=? AND request_id=?').get(owner,b.requestId) as any;if(saved.digest!==fingerprint)throw new ApiError('创作请求标识冲突',409);if(b.originalResearchId)this.store.db.prepare('INSERT OR IGNORE INTO research_conversation_origins VALUES(?,?)').run(saved.id,b.originalResearchId);return {id:saved.id,draftId:saved.draftId};
  }
  get(owner:string,id:string){const conversation=this.row(owner,id),turns=this.store.db.prepare('SELECT * FROM research_conversation_turns WHERE conversation_id=? ORDER BY sequence').all(id) as any[];
    return {id,draftId:conversation.draft_id,originalResearchId:(this.store.db.prepare('SELECT research_id FROM research_conversation_origins WHERE conversation_id=?').get(id) as any)?.research_id||null,turns:turns.map(turn=>{let researchId=turn.run_id;if(!researchId&&turn.state==='pending'){const receipt=this.store.db.prepare('SELECT result FROM research_write_receipts WHERE owner=? AND request_id=?').get(owner,`creation:${id}:${turn.request_id}`) as any;if(receipt){researchId=JSON.parse(receipt.result).id;this.store.db.prepare('UPDATE research_conversation_turns SET run_id=? WHERE conversation_id=? AND sequence=?').run(researchId,id,turn.sequence);}}
      const run=researchId?this.research.get(owner,researchId):null;return {sequence:turn.sequence,requestId:turn.request_id,message:turn.message,researchId,state:run?.status||turn.state,error:run?.error||turn.error,questions:researchId?this.runtime.questions.list(owner,researchId):[],messages:researchId?this.research.messages(owner,researchId):[],model:turn.model};})};
  }
  async send(owner:string,id:string,b:any,guard:()=>void=()=>{this.auth.actor(owner);}){
    guard();const conversation=this.row(owner,id);if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['message','model','requestId'].includes(k))||typeof b.message!=='string'||!b.message.trim()||b.message.length>8000||typeof b.requestId!=='string'||! /^[a-zA-Z0-9_.:-]{8,100}$/.test(b.requestId)||b.model!==undefined&&(typeof b.model!=='string'||b.model.length>200))throw new ApiError('请输入有效的创作消息和请求标识',422);
    const fingerprint=createHash('sha256').update(stable({message:b.message,model:b.model||''})).digest('hex');let turn=this.store.db.prepare('SELECT * FROM research_conversation_turns WHERE conversation_id=? AND request_id=?').get(id,b.requestId) as any;
    const view=this.get(owner,id);if(turn&&turn.digest!==fingerprint)throw new ApiError('请求标识已用于其他消息',409);const replay=view.turns.find(t=>t.requestId===b.requestId);if(replay?.researchId)return this.research.get(owner,replay.researchId);
    if(view.turns.some(t=>t.requestId!==b.requestId&&['pending','queued','running'].includes(t.state)))throw new ApiError('上一轮仍在处理中，请等待或取消后再发送',409);
    if(!turn){const sequence=(this.store.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 n FROM research_conversation_turns WHERE conversation_id=?').get(id) as any).n;this.store.db.prepare('INSERT INTO research_conversation_turns VALUES(?,?,?,?,?,?,NULL,\'pending\',NULL)').run(id,sequence,b.requestId,fingerprint,b.message,b.model||'');turn={sequence};}
    this.store.db.prepare("UPDATE research_conversation_turns SET state='pending',error=NULL WHERE conversation_id=? AND sequence=?").run(id,turn.sequence);
    try{
      const previous=view.turns.filter(t=>t.requestId!==b.requestId&&!!t.researchId).at(-1);let reuse:undefined|{reuseSessionId:string;previousProviderId:string};
      if(previous?.researchId){const run=this.research.get(owner,previous.researchId),e=this.runtime.journal.get(previous.researchId);if(run.status==='completed'&&run.sessionId&&e.authorization===this.auth.authorizationEpoch(owner))reuse={reuseSessionId:run.sessionId,previousProviderId:e.providerId};}
      const history=view.turns.filter(t=>t.requestId!==b.requestId).flatMap(t=>[{role:'user',text:t.message},...t.messages.filter(m=>m.kind!=='progress').map(m=>({role:m.kind==='user'?'user':'assistant',text:m.text}))]).slice(-20).map(m=>({...m,text:m.text.slice(0,3000)}));
      const run=await this.runtime.enqueue(owner,{versionId:conversation.draft_id,input:{message:b.message,conversationId:id,history},model:b.model,kind:'creation',requestId:`creation:${id}:${b.requestId}`},guard,{reuse,...(view.originalResearchId?{creationOrigin:{originalResearchId:view.originalResearchId}}:{})});guard();this.store.db.prepare('UPDATE research_conversation_turns SET run_id=? WHERE conversation_id=? AND sequence=?').run(run.id,id,turn.sequence);return run;
    }catch(error){this.store.db.prepare("UPDATE research_conversation_turns SET state='failed',error=? WHERE conversation_id=? AND sequence=?").run(error instanceof ApiError?error.message:'本轮未能提交给智能体',id,turn.sequence);throw error;}
  }
}
