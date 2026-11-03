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
  inspect(at = Date.now()): Finding[] {
    const findings: (Finding & {owner:string; key:string})[] = [];
    for (const row of this.store.all<{owner:string;id:string;conversation_id:string;payload:string}>("SELECT owner,id,conversation_id,payload FROM commands WHERE status='uncertain' AND json_type(payload,'$.prepared')='object' LIMIT 50")) {
      findings.push({owner:row.owner,key:`delivery:${row.id}`,finding:'delivery_unknown',evidenceRefs:{commandId:row.id,conversationId:row.conversation_id,requestId:JSON.parse(row.payload).prepared.requestId},recoveryAction:'retry_original',result:'pending'});
    }
    for (const row of this.store.all<{owner:string;command_id:string;execution_id:string;request_id:string;conversation_id:string}>("SELECT * FROM activity_runs WHERE task_id IS NOT NULL AND reported=0 AND status IN ('completed','failed','interrupted') LIMIT 50")) {
      findings.push({owner:row.owner,key:`result:${row.command_id}`,finding:'result_pending',evidenceRefs:{commandId:row.command_id,requestId:row.request_id,executionId:row.execution_id,conversationId:row.conversation_id},recoveryAction:'settle_original',result:'pending'});
    }
    for (const row of dueSchedules(this.store, new Date(at))) {
      findings.push({owner:row.owner,key:`schedule:${row.id}:${row.next_at}`,finding:'schedule_due',evidenceRefs:{scheduleId:row.id,scheduledAt:row.next_at,conversationId:row.recipientConversationId},recoveryAction:'resume_schedule',result:'pending'});
    }
    for (const {owner,key,...finding} of findings) this.store.work.record(owner,`watchdog:${key}`,'recovery',finding);
    const previous=this.store.all<{owner:string;source:string;data:string}>("SELECT r.owner,r.source,r.data FROM work_records r WHERE r.kind='recovery' AND r.sequence=(SELECT max(sequence) FROM work_records latest WHERE latest.owner=r.owner AND latest.source=r.source) ORDER BY r.sequence DESC LIMIT 100");
    for (const row of previous) {
      const record=JSON.parse(row.data) as Finding;
      if (record.result !== 'pending' || record.finding==='connection_lost') continue;
      const refs=record.evidenceRefs;
      const resolved=record.finding==='delivery_unknown'
        ? !!this.store.get('SELECT command_id FROM activity_runs WHERE owner=? AND command_id=? AND request_id=? AND execution_id IS NOT NULL',row.owner,refs.commandId!,refs.requestId!)
        : record.finding==='result_pending'
          ? !!this.store.get('SELECT command_id FROM activity_runs WHERE owner=? AND command_id=? AND reported=1',row.owner,refs.commandId!)
          : !!this.store.get('SELECT id FROM schedule_runs WHERE owner=? AND schedule_id=? AND scheduled_at=? AND command_id IS NOT NULL',row.owner,refs.scheduleId!,refs.scheduledAt!);
      if(resolved)this.store.work.record(row.owner,row.source,'recovery',{...record,result:'observed'});
    }
    return findings.map(({owner:_owner,key:_key,...finding})=>finding);
  }
  connection(conversation: ConversationRow, connected: boolean) {
    const source=`watchdog:connection:${conversation.id}`;
    if (connected && !this.store.get('SELECT sequence FROM work_records WHERE owner=? AND source=?',conversation.owner,source)) return;
    const runs=this.store.all<{command_id:string;request_id:string|null;execution_id:string|null}>("SELECT command_id,request_id,execution_id FROM activity_runs WHERE conversation_id=? AND status IN ('pending','running','waiting_for_input') LIMIT 10",conversation.id);
    this.store.work.record(conversation.owner,source,'recovery',{finding:'connection_lost',evidenceRefs:{conversationId:conversation.id,runs},recoveryAction:'reconnect',result:connected?'observed':'pending'});
  }
  records(owner: string) {
    return this.store.all<{kind:string;at:string;data:string}>("SELECT kind,at,data FROM work_records WHERE owner=? AND kind IN ('recovery','reflection') ORDER BY sequence DESC LIMIT 50",owner).map(row=>({...row,data:JSON.parse(row.data)}));
  }
}
