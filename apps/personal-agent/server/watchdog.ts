import { dueSchedules } from './schedules.js';
import type { Store, ConversationRow } from './store.js';

export interface Finding {
  finding: 'delivery_unknown' | 'result_pending' | 'schedule_due' | 'connection_lost';
  evidenceRefs: { commandId?: string; requestId?: string; executionId?: string; conversationId?: string; scheduleId?: string; scheduledAt?: string };
  recoveryAction: 'retry_original' | 'settle_original' | 'resume_schedule' | 'reconnect';
  result: 'pending' | 'observed';
}
export class Watchdog {
  constructor(private store: Store) {}
  inspect(at = Date.now(), owner?: string): Finding[] {
    const findings: Finding[] = [];
    for (const row of this.store.all<{command_id:string;execution_id:string;request_id:string;conversation_id:string}>(`SELECT command_id,execution_id,request_id,conversation_id FROM activity_runs
      WHERE task_id IS NOT NULL AND reported=0 AND status IN ('completed','failed','interrupted') AND (? IS NULL OR owner=?) LIMIT 50`, owner ?? null, owner ?? null)) {
      findings.push({finding:'result_pending',evidenceRefs:{commandId:row.command_id,requestId:row.request_id,executionId:row.execution_id,conversationId:row.conversation_id},recoveryAction:'settle_original',result:'pending'});
    }
    for (const row of dueSchedules(this.store, new Date(at))) {
      if (owner && row.owner !== owner) continue;
      findings.push({finding:'schedule_due',evidenceRefs:{scheduleId:row.id,scheduledAt:row.next_at,conversationId:row.recipientConversationId},recoveryAction:'resume_schedule',result:'pending'});
    }
    return findings;
  }
  connection(conversation: ConversationRow, connected: boolean) {
    const source=`watchdog:connection:${conversation.id}`;
    if (connected && !this.store.get('SELECT sequence FROM work_records WHERE owner=? AND source=?',conversation.owner,source)) return;
    const runs=this.store.all<{command_id:string;request_id:string|null;execution_id:string|null}>("SELECT command_id,request_id,execution_id FROM activity_runs WHERE conversation_id=? AND status IN ('pending','running','waiting_for_input') LIMIT 10",conversation.id);
    this.store.work.record(conversation.owner,source,'recovery',{finding:'connection_lost',evidenceRefs:{conversationId:conversation.id,runs},recoveryAction:'reconnect',result:connected?'observed':'pending'});
  }
  records(owner: string) {
    const at = Date.now();
    const pending = this.inspect(at, owner).map(data => ({kind:'recovery',at:new Date(at).toISOString(),data}));
    const history = this.store.all<{kind:string;at:string;data:string}>("SELECT kind,at,data FROM work_records WHERE owner=? AND kind IN ('recovery','reflection') ORDER BY sequence DESC LIMIT 50",owner).map(row=>({...row,data:JSON.parse(row.data)}));
    return [...pending, ...history].slice(0, 50);
  }
}
