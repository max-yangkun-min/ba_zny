import type { ConnectorAuthorization, FeishuBotOperationResult, FeishuBotReceipt, FeishuMessageQuestion } from '@blade-hq/agent-client';
import { readConnectorCard, startCardAuthorization } from './connector-cards.js';
import { cardRequirement } from './connector-recovery.js';
import type { Engine } from './engine.js';
import { currentManagedAuthorization } from './managed-push.js';
import { selectedCardAnswer, type CardActionEvent } from './feishu-rendering.js';
import { freezeInputTime, ownerInputTimeZone } from './input-time.js';
import { queueUserInput } from './user-input.js';
import { isOwnerFeishuInput } from './owner-input.js';
import { effectiveForwardingMode, forwardingMode } from './feishu-forwarding-mode.js';
export { forwardingMode } from './feishu-forwarding-mode.js';
/** A definite, user-actionable failure. Anything else before the first send is retried. */
class ForwardFailure extends Error {}
const RETRY_WINDOW_MS = 10*60_000, RETRY_DELAY_MS = 30_000;
interface Forward { message_id:string;publication_id:string;owner:string;conversation_id:string;payload:string|null;status:string;remote_message_id:string|null;chat_id:string|null;connection_id:string|null;app_id:string|null;recipient:string|null;error:string|null }
// Match the official HTTPS addresses accepted by DeviceConnection's QR display.
function officialURL(value: string | undefined) {
  try {
    const url=new URL(value!);
    return url.protocol==='https:' && !url.username && !url.password && !url.port
      && ['feishu.cn','larksuite.com','larkoffice.com'].some(domain=>url.hostname===domain||url.hostname.endsWith(`.${domain}`)) ? url.href : undefined;
  } catch { return undefined; }
}
export class FeishuForwarding {
  private processing?: Promise<void>;
  private retryAt = new Map<string, number>();
  constructor(private engine:Engine) {}
  private get store(){return this.engine.store}
  status(owner:string) {
    const mode=effectiveForwardingMode(this.store.userPreferences(owner).feishuMessageSync);
    // Only the latest settled forward counts; a later success clears an old failure.
    const latest=this.store.get<{status:string;error:string|null}>("SELECT status,error FROM feishu_forwards WHERE owner=? AND status IN ('sent','failed') ORDER BY rowid DESC LIMIT 1",owner);
    return {mode,lastError:latest?.status==='failed' ? latest.error : null};
  }
  set(owner:string,mode:typeof forwardingMode[number]) {this.store.saveUserPreferences(owner,{feishuMessageSync:mode});this.store.event(owner);this.engine.wake();return this.status(owner)}
  tick() { if(this.processing)return this.processing;this.processing=this.process().finally(()=>{this.processing=undefined});return this.processing }
  private async process() {
    // Give new publications their own budget; unresolved receipts must never
    // consume all send slots. Keep ordering within each publication unchanged.
    // Rows waiting out a retry delay must not use up the batch budget.
    const now=Date.now();for(const [key,at] of this.retryAt)if(at<=now)this.retryAt.delete(key);
    const waiting=JSON.stringify([...this.retryAt.keys()]);
    const batch = (status:string) => this.store.all<Forward>("SELECT f.* FROM feishu_forwards f WHERE status=? AND f.message_id NOT IN (SELECT value FROM json_each(?)) AND NOT EXISTS(SELECT 1 FROM feishu_forwards earlier WHERE earlier.publication_id=f.publication_id AND earlier.rowid<f.rowid AND earlier.status<>'sent') ORDER BY rowid LIMIT 20",status,waiting);
    const rows = [...batch('pending'),...batch('unknown')];
    for(const row of rows) {
      if(this.engine.isResetting(row.owner))continue;
      const conversation=this.store.conversation(row.conversation_id);
      if(!conversation || conversation.owner!==row.owner || conversation.archived)continue;
      const client=this.engine.blade.client(row.owner);
      let timer:ReturnType<typeof setTimeout>|undefined;
      const controller=new AbortController();
      try {
        const work=async()=>{
          // Later parts only send after earlier ones, so settle them together.
          const cancel=()=>this.store.run("UPDATE feishu_forwards SET status='cancelled' WHERE message_id=? OR (publication_id=? AND status='pending' AND rowid>(SELECT rowid FROM feishu_forwards WHERE message_id=?))",row.message_id,row.publication_id,row.message_id);
          if(row.status==='pending' && this.status(row.owner).mode==='off') {cancel();return}
          const office=await currentManagedAuthorization(this.engine,row.owner,'connector.builtin.feishu');
          // No answer (timeout/transport) is not a verdict; retry instead of failing.
          if(!office)throw new Error('暂时读不到飞书办公连接');
          if(!office.connection_id || office.enabled===false || office.connected===false) {
            // The default applies to everyone; without Feishu there is simply nothing to sync.
            if(row.status==='pending' && this.store.userPreferences(row.owner).feishuMessageSync===undefined) {cancel();return}
            throw new ForwardFailure('飞书办公连接没有连上，消息没能发到飞书');
          }
          if(!office.app_id || !office.owner_open_id)throw new ForwardFailure('还没确认你在飞书里的账号，请重新连接飞书办公连接');
          if(row.connection_id && (row.connection_id!==office.connection_id || row.app_id!==office.app_id || row.recipient!==office.owner_open_id))throw new ForwardFailure('飞书办公连接已换成别的账号，这条消息请在 PA 查看');
          const scope={connection_id:office.connection_id,app_id:office.app_id};
          let response:FeishuBotOperationResult<FeishuBotReceipt>;
          if(row.status==='unknown') {
            // An ambiguous result is queried, never resent (even NOT_FOUND).
            response=await client.feishuBots.getReceipt(scope.connection_id,{reference_scope:scope,idempotency_key:row.message_id},{signal:controller.signal});
          } else {
            const rules=await client.connectors.rules('connector.builtin.feishu');
            if(rules.groups.some(group=>group.current==='off' && group.tools.some(tool=>tool==='message_send' || tool.endsWith(':message_send'))))throw new ForwardFailure('飞书连接器的“发送消息”已关闭，消息没能发到飞书');
            controller.signal.throwIfAborted();
            let rendered: {text:string;question?:FeishuMessageQuestion;card_callback_enabled:false};
            if(cardRequirement(this.engine,row.publication_id)) {
              const card=await readConnectorCard(this.engine,row.owner,row.publication_id);
              if(card.completed || card.connectionChanged || card.ready) {cancel();return}
              const required=cardRequirement(this.engine,row.publication_id)!;
              if(required.connection_id!==scope.connection_id || required.app_id!==scope.app_id) {cancel();return}
              const businessNames=(card.capabilityNames ?? []).filter(name=>!!name && !/[a-z]+[:_][a-z_]+/i.test(name));
              const purpose=businessNames.length ? businessNames.join('、') : '完成你交代的飞书工作';
              let text: string;
              if(card.mode==='manual') {
                const manual=officialURL(card.manualURL);
                const permissions=(card.permissionNames ?? []).filter(name=>!!name && !/[a-z]+[:_][a-z_]+/i.test(name));
                text=`助手要${purpose}，需要管理员在飞书开放平台开通相关权限。请联系管理员开通“${permissions?.length ? permissions.join('、') : purpose}”权限，完成后在 PA 中打开原授权卡片继续。${manual ? `\n\n[前往飞书开放平台](<${manual}>)` : ''}`;
              } else if(card.mode==='enable') {
                text=`助手要${purpose}，请在 PA 中打开原授权卡片，确认启用飞书连接后继续。`;
              } else {
                const result=await startCardAuthorization(this.engine,row.owner,row.publication_id,card.name);
                controller.signal.throwIfAborted();
                if(result.connection_id!==scope.connection_id || result.app_id!==scope.app_id) {cancel();return}
                const url=!result.error && (!result.expires_at || result.expires_at>Date.now()/1000) ? officialURL(result.authorization_url) : undefined;
                text=`助手要${purpose}，${card.identity==='bot'?'需应用所有者扫码开通飞书应用权限':'需要你授权'}。${url ? `\n\n[去授权](<${url}>)` : result.error?.code==='AUTHORIZATION_IN_PROGRESS' ? '\n\n请先完成上一条授权，完成后再回 PA 原卡片继续。' : '\n\n请在 PA 中打开原授权卡片继续授权。'}\n\n链接过期后，请在 PA 中打开原卡片重新授权。授权完成后，助手会继续原任务。`;
              }
              const finalCard=await readConnectorCard(this.engine,row.owner,row.publication_id);
              const finalOffice=await currentManagedAuthorization(this.engine,row.owner,'connector.builtin.feishu');
              if(finalCard.completed || finalCard.connectionChanged || finalCard.ready || finalOffice?.connection_id!==scope.connection_id || finalOffice?.app_id!==scope.app_id || finalOffice?.owner_open_id!==office.owner_open_id || finalOffice?.enabled===false) {cancel();return}
              rendered={text,card_callback_enabled:false};
            } else rendered=JSON.parse(row.payload!) as typeof rendered;
            controller.signal.throwIfAborted();
            // Freeze identity and exact Markdown before the first network write.
            this.store.run("UPDATE feishu_forwards SET status='unknown',connection_id=?,app_id=?,recipient=?,payload=? WHERE message_id=?",scope.connection_id,scope.app_id,office.owner_open_id,JSON.stringify(rendered),row.message_id);
            response=await client.feishuBots.sendMessage(scope.connection_id,{...rendered,user_id:office.owner_open_id,reference_scope:scope,idempotency_key:row.message_id},{signal:controller.signal});
          }
          controller.signal.throwIfAborted();
          if(response.reference_scope.connection_id!==scope.connection_id || response.reference_scope.app_id!==scope.app_id)throw new Error('飞书回执不属于原连接');
          const receipt=response.data;
          if(response.ok && response.outcome==='success' && receipt?.status==='succeeded' && (receipt.message_id || receipt.result?.data?.message_id)) {
            this.store.run("UPDATE feishu_forwards SET status='sent',remote_message_id=?,chat_id=?,error=NULL WHERE message_id=?",receipt.message_id ?? receipt.result?.data?.message_id ?? null,receipt.chat_id ?? receipt.result?.data?.chat_id ?? null,row.message_id);
          } else {
            this.store.run('UPDATE feishu_forwards SET status=? WHERE message_id=?',receipt?.status==='rejected' || response.outcome==='failed' && row.status==='pending' ? 'failed' : 'unknown',row.message_id);
            throw new Error(receipt?.error?.message ?? response.error?.message ?? '飞书发送结果待核对，未重复发送');
          }
        };
        await Promise.race([work(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new Error('飞书同步超时，结果待核对'));},cardRequirement(this.engine,row.publication_id) ? 15_000 : 3000)})]);
        this.retryAt.delete(row.message_id);
      } catch(error) {
        const current=this.store.get<{status:string;created_at:string}>("SELECT f.status,m.created_at FROM feishu_forwards f JOIN messages m ON m.id=f.publication_id WHERE f.message_id=?",row.message_id);
        // Nothing was sent yet: transient problems wait and retry for a while.
        if(current?.status==='pending' && !(error instanceof ForwardFailure) && Date.now()-Date.parse(current.created_at)<RETRY_WINDOW_MS) {this.retryAt.set(row.message_id,Date.now()+RETRY_DELAY_MS);continue}
        this.retryAt.delete(row.message_id);
        const reason=current?.status==='pending' && !(error instanceof ForwardFailure) ? '暂时连不上飞书，已停止重试' : cardRequirement(this.engine,row.publication_id) ? '飞书授权提示未能确认送达，请在 PA 中查看原卡片' : this.engine.safeError(error);
        this.store.run("UPDATE feishu_forwards SET error=?,status=CASE WHEN status='pending' THEN 'failed' ELSE status END WHERE message_id=?",reason,row.message_id);
        this.store.run("UPDATE feishu_forwards SET status='failed',error=? WHERE publication_id=? AND status='pending' AND rowid>(SELECT rowid FROM feishu_forwards WHERE message_id=?) AND (SELECT status FROM feishu_forwards WHERE message_id=?)='failed'",reason,row.publication_id,row.message_id,row.message_id);
        this.store.event(row.owner);
      } finally {clearTimeout(timer);controller.abort()}
    }
  }
  async receive(owner:string,view:ConnectorAuthorization,event:{platform:string;type:string;message_id:string;connection_id?:string;app_id?:string;chat_id:string;chat_type?:string;sender_id:string;reply_to_message_id?:string;content:string;action?:CardActionEvent['action']}) {
    if(!['message.received','card.action.trigger'].includes(event.type))return false;
    if(event.type==='card.action.trigger' && event.message_id!==`card-action:${event.action?.event_id}`)throw new Error('点击事件身份不匹配');
    const original=event.reply_to_message_id;
    if(!original)return false;
    const row=this.store.get<Forward>('SELECT * FROM feishu_forwards WHERE owner=? AND connection_id=? AND app_id=? AND remote_message_id=?',owner,event.connection_id ?? '',event.app_id ?? '',original);
    if(!row)return false;
    if(row.chat_id && row.chat_id!==event.chat_id)throw new Error('飞书回复不属于原私聊');
    if(!isOwnerFeishuInput(view,{...event,chat_type:event.type==='card.action.trigger' ? 'p2p' : event.chat_type ?? 'unknown',type:'message.received'}))throw new Error('只有本人可回复同步消息');
    const requestId=`feishu:${event.connection_id}:${event.message_id}`;
    if(this.store.message(owner,requestId))return true;
    const conversation=this.store.conversation(row.conversation_id);
    if(!conversation || conversation.owner!==owner || conversation.archived)throw new Error('原会话已结束');
    const context={id:'pa:feishu-owner-reply',label:'本人飞书回复',content:'本人在飞书私聊中回复了 PA 发布的消息。',data:{replyTo:row.publication_id}};
    const time=freezeInputTime(ownerInputTimeZone(this.store,owner));
    if(this.store.question(owner,row.publication_id)?.status==='waiting') {
      const answer=event.type==='card.action.trigger' ? selectedCardAnswer(event as CardActionEvent,JSON.parse(row.payload!).question as FeishuMessageQuestion) : {selections:{},custom:{0:event.content}};
      await this.engine.questions.queueAnswer(owner,row.publication_id,answer,{ownerInput:true,requestId,content:event.content,context,...time});
    } else {
      if(event.type==='card.action.trigger')throw new Error('原提问已回答或结束');
      const recipient = conversation.role === 'worker' && conversation.task_id ? this.store.conversation(this.store.taskRecipient(owner,conversation.task_id))! : conversation;
      queueUserInput(this.store,recipient,{ownerInput:true,messageId:requestId,content:event.content,attachments:[],replyTo:row.publication_id,contextAttachments:[context],...time});
    }
    this.engine.wake();return true;
  }
}
