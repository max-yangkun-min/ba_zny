import type {DeliveryReceipt} from '@blade-hq/agent-client';
import {ApiError,type Store} from '../store.js';
import type {ResearchService} from './service.js';
import {stable} from '../market/contracts.js';
import type {ResearchQuestion,QuestionAnswer} from '../../shared/research.js';

/** Persist native BA questions as application-owned business interactions. */
export function questionAnswerText(questions:ResearchQuestion['questions'],answer:QuestionAnswer){
 return questions.map((q,i)=>q.question+'：'+[...(answer.selections[i]||[]).map(n=>q.options[n].label),answer.custom[i]].filter(Boolean).join('；')).join('\n');
}
export class ResearchQuestions {
  constructor(private store:Store,private research:ResearchService){
    store.db.exec(`CREATE TABLE IF NOT EXISTS research_questions(research_id TEXT NOT NULL REFERENCES research_runs(id) ON DELETE CASCADE,tool_id TEXT NOT NULL,body TEXT NOT NULL,state TEXT NOT NULL,answer TEXT,request_id TEXT,PRIMARY KEY(research_id,tool_id))`);
    // A previous process can no longer own its local send wait. Keep its identity.
    store.db.exec("UPDATE research_questions SET state='unknown' WHERE state='sending'");
  }
  list(owner:string,id:string):ResearchQuestion[]{this.research.get(owner,id);return this.store.db.prepare('SELECT * FROM research_questions WHERE research_id=? ORDER BY rowid').all(id).map((r:any)=>({toolCallId:r.tool_id,questions:JSON.parse(r.body).questions,state:r.state,answer:r.answer?JSON.parse(r.answer):null}));}
  private body(value:any){
    if(!value||!Array.isArray(value.questions)||!value.questions.length||value.questions.length>20||value.questions.some((q:any)=>!q||typeof q.question!=='string'||!q.question.trim()||!Array.isArray(q.options)||q.options.length>30||q.options.some((o:any)=>!o||typeof o.label!=='string'||o.description!==undefined&&typeof o.description!=='string')))throw new ApiError('提问内容格式无效',422);
    return {questions:value.questions.map((q:any)=>({question:q.question,options:q.options.map((o:any)=>({label:o.label,description:o.description||''})),multiSelect:q.multiSelect===true}))};
  }
  private normalize(questions:ResearchQuestion['questions'],value:any):QuestionAnswer{
    const selections=value.selections||{},custom=value.custom||{};
    if(!selections||typeof selections!=='object'||Array.isArray(selections)||!custom||typeof custom!=='object'||Array.isArray(custom)||Object.keys({...selections,...custom}).some(k=>!/^\d+$/.test(k)||Number(k)>=questions.length))throw new ApiError('回答索引无效',422);
    const result:QuestionAnswer={selections:{},custom:{}};
    for(let i=0;i<questions.length;i++){
      const chosen=selections[i]||[],text=custom[i]||'';
      if(!Array.isArray(chosen)||chosen.some((n:unknown)=>!Number.isInteger(n)||Number(n)<0||Number(n)>=questions[i].options.length)||!questions[i].multiSelect&&chosen.length>1||typeof text!=='string'||text.length>4000||!chosen.length&&!text.trim())throw new ApiError('请回答每个问题并选择有效选项',422);
      result.selections[i]=[...new Set<number>(chosen)].sort((a,b)=>a-b);result.custom[i]=text.trim();
    }
    return result;
  }
  private accepted(owner:string,id:string,toolId:string,answer:QuestionAnswer){
    const row=this.store.db.prepare('SELECT * FROM research_questions WHERE research_id=? AND tool_id=?').get(id,toolId) as any;if(!row)return;
    if(row.state!=='answered'||row.answer!==stable(answer))this.store.db.prepare("UPDATE research_questions SET state='answered',answer=? WHERE research_id=? AND tool_id=?").run(stable(answer),id,toolId);
    const questions=JSON.parse(row.body).questions as ResearchQuestion['questions'];
    const text=questionAnswerText(questions,answer);
    this.research.recordUserAnswer(owner,id,toolId,text,answer);
  }
  capture(owner:string,id:string,turns:any[],guard:()=>void){
    guard();const run=this.research.get(owner,id);
    if(run.status==='running')for(const turn of turns)for(const tool of turn.tool_calls||[]){
      if((tool.tool_name||tool.name)!=='AskUserQuestion'||tool.status!=='awaiting_answer'||typeof tool.id!=='string')continue;
      try{const body=this.body(typeof tool.arguments==='string'?JSON.parse(tool.arguments):tool.arguments);this.store.db.prepare("INSERT OR IGNORE INTO research_questions VALUES(?,?,?,'pending',NULL,NULL)").run(id,tool.id,JSON.stringify(body));}catch{/* Incomplete streaming arguments are revisited on the next projection. */}
    }
    // Optimistic SDK askAnswers are not proof of receipt. Only persisted user
    // turn blocks confirm consumption; an accepted ACK only confirms admission.
    for(const turn of turns){if(turn.role!=='user'||!(turn.sequence>0))continue;for(const block of turn.blocks||[]){
      if(block.type!=='ask_user_answer'||typeof block.tool_call_id!=='string')continue;
      const row=this.store.db.prepare('SELECT body,request_id FROM research_questions WHERE research_id=? AND tool_id=?').get(id,block.tool_call_id) as any;if(!row||row.request_id&&turn.client_request_id!==row.request_id)continue;
      try{const answer=this.normalize(JSON.parse(row.body).questions,block.content);guard();this.accepted(owner,id,block.tool_call_id,answer);}catch{/* Other or incomplete projection blocks do not establish a receipt. */}
    }}
  }
  async answer(owner:string,id:string,b:any,guard:()=>void,send:(toolId:string,answer:QuestionAnswer,text:string)=>Promise<DeliveryReceipt>){
    guard();const run=this.research.get(owner,id);
    if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['toolCallId','selections','custom','requestId'].includes(k))||typeof b.toolCallId!=='string'||!b.toolCallId||typeof b.requestId!=='string'||!/^[a-zA-Z0-9_.:-]{8,160}$/.test(b.requestId))throw new ApiError('回答请求无效',422);
    const row=this.store.db.prepare('SELECT * FROM research_questions WHERE research_id=? AND tool_id=?').get(id,b.toolCallId) as any;if(!row)throw new ApiError('当前待回答问题不存在',404);
    const answer=this.normalize(JSON.parse(row.body).questions,b),body=stable(answer);
    if(row.request_id){if(row.request_id!==b.requestId||row.answer!==body)throw new ApiError('问题已有回答请求，请先核对当前状态',409);if(row.state!=='unknown')return this.list(owner,id).find(q=>q.toolCallId===b.toolCallId)!;}
    if(run.status!=='running')throw new ApiError('本轮已结束，不能继续作答',409);
    if(row.state==='answered')throw new ApiError('问题已经回答',409);
    const claim=this.store.db.prepare("UPDATE research_questions SET state='sending',answer=?,request_id=? WHERE research_id=? AND tool_id=? AND ((request_id IS NULL AND state='pending') OR (request_id=? AND state='unknown'))").run(body,b.requestId,id,b.toolCallId,b.requestId);if(!claim.changes)throw new ApiError('回答状态已改变，请刷新',409);
    let receipt:DeliveryReceipt;
    try{receipt=await send(b.toolCallId,answer,questionAnswerText(JSON.parse(row.body).questions,answer));guard();}
    catch{this.store.db.prepare("UPDATE research_questions SET state='unknown' WHERE research_id=? AND tool_id=? AND state='sending'").run(id,b.toolCallId);return this.list(owner,id).find(q=>q.toolCallId===b.toolCallId)!;}
    if(receipt.status==='rejected'){
      this.store.db.prepare("UPDATE research_questions SET state='pending',answer=NULL,request_id=NULL WHERE research_id=? AND tool_id=? AND state='sending'").run(id,b.toolCallId);
      throw new ApiError(receipt.message||'回答未被接收',409);
    }
    if(receipt.status!=='accepted')this.store.db.prepare("UPDATE research_questions SET state='unknown' WHERE research_id=? AND tool_id=? AND state='sending'").run(id,b.toolCallId);
    return this.list(owner,id).find(q=>q.toolCallId===b.toolCallId)!;
  }
}
