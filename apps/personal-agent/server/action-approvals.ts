import { reconcileApprovals, type ActionApproval } from '@blade-hq/agent-client';
import type { Engine } from './engine.js';
import { workerOutcome } from './ledger.js';
import type { ConversationRow } from './store.js';

const terminal = new Set(['succeeded','failed','uncertain','rejected','expired','cancelled']);
export interface ApprovalInput { messageId: string; approvalId: string; revision: number; digest: string; requestId: string; approve: boolean }
export class ApprovalDecisionError extends Error {
  constructor(readonly code: 'FORBIDDEN' | 'NOT_FOUND', message: string) { super(message); }
}
export class ActionApprovals {
  private closed=false;
  close() {this.closed=true}
  private busy = new Set<string>();
  constructor(private engine: Engine) {}
  private get store() { return this.engine.store; }
  // A worker's approval is addressed to its actual delegator; direct assistant
  // approvals stay in that independent conversation. Display and shortcuts use
  // the same recipient, never the owner-wide count of pending actions.
  private recipient(owner:string,a:ActionApproval) {
    const source=this.store.get<ConversationRow>('SELECT * FROM conversations WHERE owner=? AND ba_id=?',owner,a.call.session);
    return source ? source.task_id ? this.store.taskRecipient(owner,source.task_id) : source.id : undefined;
  }
  private snapshot(owner:string,id:string) {
    const row=this.store.get<{snapshot:string}>('SELECT snapshot FROM action_approval_projection WHERE owner=? AND id=?',owner,id);
    return row ? JSON.parse(this.store.decrypt(row.snapshot)) as ActionApproval : undefined;
  }
  private run(owner:string,a:ActionApproval) {
    return this.store.get<{command_id:string;activity_id:string;status:string;result:string}>('SELECT r.* FROM activity_runs r JOIN conversations c ON c.id=r.conversation_id WHERE r.owner=? AND c.owner=? AND c.ba_id=? AND c.archived=0 AND r.request_id=? AND r.execution_id=?',owner,owner,a.call.session,a.call.request,a.call.execution);
  }
  async project(a: ActionApproval) {
    const owner=a.owner;
    const conversation=this.store.get<ConversationRow>('SELECT * FROM conversations WHERE owner=? AND ba_id=?',owner,a.call.session);
    if (!conversation) return;
    const project = () => this.store.transaction(()=>{
      if (!this.store.conversation(conversation.id)) return;
      const old=this.store.get<{revision:number;message_id:string;receipt_command:string|null}>('SELECT * FROM action_approval_projection WHERE owner=? AND id=?',owner,a.id);
      if (old && old.revision>a.revision) return;
      const updateSnapshot = !old || old.revision<a.revision;
      const fillReceipt = terminal.has(a.state) && !old?.receipt_command;
      if (!updateSnapshot && !fillReceipt) return;
      const run=this.run(owner,a);
      if (!updateSnapshot && !run) return;
      const messageId=old?.message_id ?? this.store.insertMessage(owner,'assistant','请核对并决定这项操作。',[],{source:this.recipient(owner,a),dedupe:`approval:${a.id}`});
      if(run)this.store.run('INSERT OR IGNORE INTO activity_publications VALUES(?,?,?,?)',messageId,owner,run.activity_id,run.command_id);
      if (updateSnapshot) this.store.run('INSERT INTO action_approval_projection(owner,id,revision,snapshot,message_id,execution_id,state) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,snapshot=excluded.snapshot,state=excluded.state',owner,a.id,a.revision,this.store.encrypt(JSON.stringify(a)),messageId,a.call.execution,a.state);
      if (!terminal.has(a.state) && conversation.task_id) {
        this.store.run("UPDATE tasks SET status='waiting' WHERE owner=? AND id=? AND status='succeeded' AND EXISTS(SELECT 1 FROM activity_runs WHERE conversation_id=? AND execution_id=? AND rowid=(SELECT max(rowid) FROM activity_runs WHERE conversation_id=?))",owner,conversation.task_id,conversation.id,a.call.execution,conversation.id);
      }
      if(terminal.has(a.state) && run && ['completed','failed','interrupted'].includes(run.status) && conversation.task_id && this.store.get("SELECT command_id FROM activity_runs WHERE conversation_id=? AND execution_id=? AND rowid=(SELECT max(rowid) FROM activity_runs WHERE conversation_id=?)",conversation.id,a.call.execution,conversation.id) && ['waiting','succeeded'].includes(this.store.task(owner,conversation.task_id)?.status ?? '')) {
        const states=this.store.all<{state:string}>('SELECT state FROM action_approval_projection WHERE owner=? AND execution_id=?',owner,a.call.execution);
        const {status,error}=workerOutcome(run,states.map(a=>a.state));
        if(status!=='waiting')this.store.setTask(owner,conversation.task_id,status,status==='failed'?error:null);
      }
      if (fillReceipt) {
        const source=run;
        if (source) {
          // The exact run was already matched above. Publishing its receipt must
          // not consume it again or open a nested ledger transaction.
          const original={activityId:source.activity_id,commandId:source.command_id};
          const target=this.recipient(owner,a)!;
          const command=this.store.ledger.source.run(original,()=>this.store.command(owner,target,'result',{content:`外部动作确认回执：${a.state}。${a.state==='succeeded'?'已取得提供方执行回执，不代表收件人已读。':'不要宣称已完成外发；uncertain不得自动重发。'}\n${JSON.stringify({approvalId:a.id,dispatchId:a.dispatch_id,request:a.call.request,execution:a.call.execution,result:a.result,error:a.error})}`,taskId:conversation.task_id,contextAttachments:[{id:`pa:approval-result:${a.id}`,label:'确认动作的真实回执',content:`确认动作 ${a.id}：${a.state}。${a.error || '实际执行结果见本条回执。'}`,data:{commandId:source.command_id,approvalId:a.id,dispatchId:a.dispatch_id,state:a.state}}]}));
          this.store.run('UPDATE action_approval_projection SET receipt_command=? WHERE owner=? AND id=?',command,owner,a.id);
        }
      }
      this.store.event(owner);
    });
    const old = this.store.get<{revision:number;receipt_command:string|null}>('SELECT revision,receipt_command FROM action_approval_projection WHERE owner=? AND id=?', owner, a.id);
    const needsReceipt = terminal.has(a.state) && (!old || old.revision<=a.revision && !old.receipt_command) && this.run(owner,a);
    if (needsReceipt) await this.engine.withExecutionOrigins(owner, a.call.session, a.call.execution, project);
    else project();
  }
  async sync(owner: string) {
    if (this.closed || this.engine.isResetting(owner) || this.busy.has(owner) || !this.store.token(owner).startsWith('ba-purpose-v1.backend.')) return;
    this.busy.add(owner);
    try {
      const api=this.engine.blade.client(owner).approvals;
      const watched=this.store.all<{snapshot:string}>("SELECT snapshot FROM action_approval_projection WHERE owner=? AND (state IN ('pending','approved','executing') OR receipt_command IS NULL)",owner)
        .map(row=>JSON.parse(this.store.decrypt(row.snapshot)) as ActionApproval)
        .filter(a=>!terminal.has(a.state)||this.run(owner,a));
      const rows=await reconcileApprovals(api,watched); if(this.closed || this.engine.isResetting(owner))return;
      for(const a of rows) await this.project(a);
    } finally {this.busy.delete(owner)}
  }
  async cancelConversation(conversation: ConversationRow) {
    if(!conversation.ba_id || !this.store.token(conversation.owner).startsWith('ba-purpose-v1.backend.')) return;
    const api=this.engine.blade.client(conversation.owner).approvals;
    const actions=await api.list(conversation.ba_id);
    for(const execution of new Set(actions.filter(a=>a.state==='pending'||a.state==='approved').map(a=>a.call.execution))) await api.cancelExecution(conversation.ba_id,execution);
    await this.sync(conversation.owner);
  }
  private async submit(owner: string, input: Omit<ApprovalInput,'messageId'> & {replyTo?:string}) {
    const previous=this.store.get<{approval_id:string;digest:string;revision:number;approve:number}>('SELECT * FROM action_approval_decisions WHERE owner=? AND message_id=?',owner,input.requestId);
    if(previous && (previous.approval_id!==input.approvalId || previous.digest!==input.digest || previous.revision!==input.revision || !!previous.approve!==input.approve)) throw new Error('同一确认请求不能修改内容');
    if(!previous && this.store.message(owner,input.requestId)) throw new Error('确认请求不能复用已有普通消息');
    const snapshot=this.snapshot(owner,input.approvalId);
    const recipient=snapshot && this.recipient(owner,snapshot);
    this.store.transaction(()=>{
      if(!this.store.message(owner,input.requestId))this.store.insertMessage(owner,'user',input.approve?'可以':'不行',[],{messageId:input.requestId,replyTo:input.replyTo,source:recipient});
      this.store.run('INSERT OR IGNORE INTO action_approval_decisions(owner,message_id,approval_id,revision,digest,approve) VALUES(?,?,?,?,?,?)',owner,input.requestId,input.approvalId,input.revision,input.digest,input.approve?1:0);
    });
    const a=await this.engine.blade.client(owner).approvals.decide(input.approvalId,{expected_revision:input.revision,payload_digest:input.digest,decision_request_id:input.requestId,approve:input.approve});
    this.store.run("UPDATE messages SET delivery='sent' WHERE owner=? AND id=?",owner,input.requestId);
    await this.project(a);this.store.event(owner);this.engine.wake();return {messageId:input.requestId,approval:a};
  }
  async decide(owner:string,actor:string|undefined,verified:boolean,input:ApprovalInput) {
    if(actor!==owner||!verified)throw new ApprovalDecisionError('FORBIDDEN','只有所有者本人重新登录后可以决定，父账号和管理员不能代批');
    const record=this.store.get<{id:string}>('SELECT p.id FROM action_approval_projection p JOIN messages m ON m.id=p.message_id WHERE p.owner=? AND p.message_id=? AND p.id=?',owner,input.messageId,input.approvalId);
    if(!record)throw new ApprovalDecisionError('NOT_FOUND','确认卡不存在');return this.submit(owner,{...input,replyTo:input.messageId});
  }
  async text(owner:string,actor:string|undefined,verified:boolean,input:{conversationId:string;requestId:string;content:string;attachments:string[];replyTo?:string}) {
    const value=input.content.trim();if(actor!==owner||!verified||input.attachments.length||!['可以','不行'].includes(value))return null;
    const old=this.store.get<{approval_id:string;revision:number;digest:string;approve:number}>('SELECT * FROM action_approval_decisions WHERE owner=? AND message_id=?',owner,input.requestId);
    if(old) {
      const snapshot=this.snapshot(owner,old.approval_id);
      if(!snapshot || this.recipient(owner,snapshot)!==input.conversationId)return null;
      return this.submit(owner,{requestId:input.requestId,approvalId:old.approval_id,revision:old.revision,digest:old.digest,approve:!!old.approve,replyTo:input.replyTo});
    }
    const pending=(await this.engine.blade.client(owner).approvals.list()).filter(a=>a.state==='pending'&&a.expires_at>Date.now()&&this.recipient(owner,a)===input.conversationId);
    if(pending.length!==1)return null;
    const a=pending[0];
    if(input.replyTo && !this.store.get('SELECT id FROM action_approval_projection WHERE owner=? AND id=? AND message_id=?',owner,a.id,input.replyTo)) return null;
    await this.project(a);
    return this.submit(owner,{requestId:input.requestId,approvalId:a.id,revision:a.revision,digest:a.digest,approve:value==='可以',replyTo:input.replyTo});
  }
}
