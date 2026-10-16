import {randomUUID} from 'node:crypto';
import {ApiError} from './store.js';
import {V2Store,checkPackage} from './v2-store.js';
import type {Job} from '../shared/v2.js';

export const CREATION_CHAT_POLICY='本轮是持续策略创作对话。先理解用户本轮是在提问、澄清还是要求修改，参考当前草稿和最近8轮真实讨论。用户未明确、会改变业务含义的关键条件（机会、计算标准、适用条件、推荐时点）先用少量问题和选项请用户确认，不默认擅自决定；用户明确授权自行选择时可说明采用的条件。允许只讨论，不强制每轮产包。不得读取真实行情或执行选股。提交 JSON {reply:string,questions?:[{question:string,options:string[]}],package?:完整StrategyPackage,change_summary?:string[]}，用 trade-advisor submit FILE --request-id UUID 保存本轮。纯讨论只含reply/questions；条件确认或明确修改后返回完整package，正文解释修改和待验证项。不要把历史中助手建议视作用户确认。不能声称生成代码已通过真实行情验证。';

export class CreationChats {
 constructor(public store:V2Store){store.db.exec(`
 CREATE TABLE IF NOT EXISTS v2_creation_chats(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,title TEXT NOT NULL,draft_id TEXT,created TEXT NOT NULL,updated TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS v2_creation_turns(sequence INTEGER PRIMARY KEY AUTOINCREMENT,chat_id TEXT NOT NULL REFERENCES v2_creation_chats(id) ON DELETE CASCADE,job_id TEXT NOT NULL UNIQUE REFERENCES v2_jobs(id) ON DELETE CASCADE);
 CREATE INDEX IF NOT EXISTS v2_creation_chats_owner ON v2_creation_chats(owner,updated);
 CREATE INDEX IF NOT EXISTS v2_creation_turns_chat ON v2_creation_turns(chat_id,sequence);`);}
 require(owner:string,id:string){this.store.actor(owner);const row=this.store.db.prepare('SELECT * FROM v2_creation_chats WHERE id=? AND owner=?').get(id,owner) as any;if(!row)throw new ApiError('创作对话不存在',404);return row;}
 list(owner:string){this.store.actor(owner);return this.store.db.prepare('SELECT id,title,draft_id,updated FROM v2_creation_chats WHERE owner=? ORDER BY updated DESC LIMIT 100').all(owner);}
 create(owner:string,draftId?:string){if(draftId!==undefined&&typeof draftId!=='string')throw new ApiError('草稿标识无效');const draft=draftId?this.store.draft(owner,draftId):null;this.store.actor(owner);const id=randomUUID(),date=new Date().toISOString();this.store.db.prepare('INSERT INTO v2_creation_chats VALUES(?,?,?,?,?,?)').run(id,owner,draft?.package.name||'新的策略对话',draft?.id||null,date,date);return this.view(owner,id);}
 view(owner:string,id:string){const chat=this.require(owner,id);const jobs=(this.store.db.prepare('SELECT j.* FROM v2_creation_turns t JOIN v2_jobs j ON j.id=t.job_id WHERE t.chat_id=? AND j.owner=? ORDER BY t.sequence').all(id,owner) as any[]).map(r=>this.store.jobRow(r));return {...chat,turns:jobs.map(j=>({job_id:j.id,content:j.input.intent,reply:j.result?.reply||'',questions:j.result?.questions||[],draft_id:j.result?.draft_id||null,change_summary:j.result?.change_summary||[],status:j.status,error:j.error,created:j.created,model:j.model})),active_job_id:jobs.find(j=>['queued','running'].includes(j.status))?.id||null};}
 send(owner:string,id:string,body:any,model:string){
  if(typeof body.content!=='string'||!body.content.trim()||body.content.length>16000)throw new ApiError('请输入本轮想法，最多16000字');
  if(typeof body.request_id!=='string'||!/^[a-zA-Z0-9_.:-]{8,160}$/.test(body.request_id))throw new ApiError('请求标识无效');
  if(body.draft_id!==undefined&&typeof body.draft_id!=='string')throw new ApiError('草稿标识无效');
  return this.store.tx(()=>{const chat=this.view(owner,id);
   const old=this.store.db.prepare('SELECT * FROM v2_jobs WHERE owner=? AND request_id=?').get(owner,body.request_id) as any;
   if(old){const j=this.store.jobRow(old);if(j.kind!=='generate'||j.input.conversation_id!==id||j.input.intent!==body.content.trim()||body.model&&j.model!==body.model||j.input.requested_draft_id!==(body.draft_id??null))throw new ApiError('重复请求的对话或内容不一致',409);return j;}
   if(chat.active_job_id)throw new ApiError('助手正在处理上一条消息，请等待回复或先停止',409);
   const draftId=body.draft_id||chat.draft_id,draft=draftId?this.store.draft(owner,draftId):null;
   const history=chat.turns.filter((t:any)=>t.status==='completed').slice(-8).map((t:any)=>({user:t.content,assistant:t.reply,questions:t.questions,change_summary:t.change_summary}));
   const job=this.store.createJob(owner,'generate',{conversation_id:id,intent:body.content.trim(),history,package:draft?.package||null,strategy_id:draft?.strategy_id||null,base_draft_id:draft?.id||null,requested_draft_id:body.draft_id??null},body.request_id,model);
   this.store.db.prepare('INSERT INTO v2_creation_turns(chat_id,job_id) VALUES(?,?)').run(id,job.id);this.store.db.prepare('UPDATE v2_creation_chats SET title=?,draft_id=?,updated=? WHERE id=?').run(chat.turns.length?chat.title:body.content.trim().slice(0,40),draft?.id||null,new Date().toISOString(),id);return job;
  });
 }
 submit(job:Job,result:any){
  if(!result||typeof result.reply!=='string'||!result.reply.trim()||result.reply.length>16000)throw new ApiError('请提供本轮给用户的回复 reply');
  const questions=result.questions??[],changes=result.change_summary??[];
  if(!Array.isArray(questions)||questions.length>5||questions.some((q:any)=>typeof q?.question!=='string'||!q.question.trim()||q.question.length>2000||!Array.isArray(q.options)||q.options.length>6||q.options.some((x:any)=>typeof x!=='string'||!x.trim()||x.length>500)))throw new ApiError('澄清问题须包含问题文本与选项数组，最多5个问题');
  if(!Array.isArray(changes)||changes.length>20||changes.some((s:any)=>typeof s!=='string'||s.length>2000))throw new ApiError('变更摘要格式无效');
  const pack=result.package?checkPackage(result.package):null;
  return this.store.tx(()=>{this.require(job.owner,job.input.conversation_id);const current=this.store.requireJob(job.owner,job.id);if(!['queued','running'].includes(current.status))throw new ApiError('本轮已结束，不能再保存草稿',409);
   const draft=pack?this.store.saveDraft(job.owner,pack,job.input.strategy_id||undefined):null;
   if(!this.store.finish(job.id,'completed',{reply:result.reply,questions,change_summary:changes,draft_id:draft?.id||null,...(pack?{package:pack}:{})},null)||this.store.requireJob(job.owner,job.id).status!=='completed')throw new ApiError('账号或任务授权失效，本轮未保存',409);
   this.store.db.prepare('UPDATE v2_creation_chats SET draft_id=COALESCE(?,draft_id),updated=? WHERE id=?').run(draft?.id||null,new Date().toISOString(),job.input.conversation_id);return {saved:true,draft_id:draft?.id||null};
  });
 }
}
