import type { CommandRow, Store } from './store.js';

// SDK queue operations already have a 10s ACK deadline. These limits cover
// PA reconciliation and queue progress warnings, never an agent's execution time.
export const DELIVERY_READ_TIMEOUT_MS = 30_000;
export const DELIVERY_CONFIRMATION_MS = 120_000;
interface Progress { since: number; attempts: number; failures: number; nextCheckAt: number; evidence?: string }

/** Retry metadata lives beside the frozen request, without replacing BA's queue. */
export class DeliveryRecovery {
  constructor(private store: Store) {}
  private payload(command: CommandRow) {
    return JSON.parse(this.store.get<CommandRow>('SELECT * FROM commands WHERE id=?', command.id)?.payload ?? command.payload);
  }
  progress(command: CommandRow): Progress | undefined { return this.payload(command).deliveryRecovery; }
  due(command: CommandRow, at = Date.now()) { return (this.progress(command)?.nextCheckAt ?? 0) <= at; }
  expired(command: CommandRow, at = Date.now()) { const progress = this.progress(command); return !!progress && at - progress.since >= DELIVERY_CONFIRMATION_MS; }
  attempt(command: CommandRow) {
    const payload = this.payload(command);
    const previous = payload.deliveryRecovery as Progress | undefined;
    payload.deliveryRecovery = { ...previous, since: previous?.since ?? Date.now(), attempts: (previous?.attempts ?? 0) + 1, failures: previous?.failures ?? 0, nextCheckAt: 0 };
    this.store.run('UPDATE commands SET payload=? WHERE id=?', JSON.stringify(payload), command.id);
  }
  defer(command: CommandRow, message: string, evidence: string) {
    const payload = this.payload(command);
    const previous = payload.deliveryRecovery as Progress | undefined;
    const same = !previous?.evidence || previous.evidence === evidence;
    const since = same ? previous?.since ?? Date.now() : Date.now();
    const failures = same ? Math.min((previous?.failures ?? 0) + 1, 5) : 1;
    payload.deliveryRecovery = { since, attempts: previous?.attempts ?? 0, failures, evidence, nextCheckAt: Date.now() + Math.min(30_000, 3000 * 2 ** (failures - 1)) };
    const prefix = Date.now() - since >= DELIVERY_CONFIRMATION_MS
      ? evidence === 'queue_pending' ? '等待执行已超过两分钟，原输入仍在排队。' : '接收确认超时，原输入已保留。'
      : evidence === 'queue_pending' ? '' : '正在核对输入是否接收。';
    this.store.transaction(() => {
      this.store.run('UPDATE commands SET payload=?,error=? WHERE id=?', JSON.stringify(payload), `${prefix}${message}`, command.id);
      this.store.event(command.owner);
    });
  }
  clear(command: CommandRow) {
    const current = this.store.get<{ payload: string; error: string | null }>('SELECT payload,error FROM commands WHERE id=?', command.id) ?? command;
    const payload = JSON.parse(current.payload);
    const previous = payload.deliveryRecovery as Progress | undefined;
    if (current.error === null && (!previous || (previous.failures === 0 && previous.nextCheckAt === 0))) return;
    // Read-only success may clear warnings, never the durable send budget.
    payload.deliveryRecovery = previous ? { since: previous.since, attempts: previous.attempts, failures: 0, nextCheckAt: 0 } : undefined;
    this.store.run('UPDATE commands SET payload=?,error=NULL WHERE id=?', JSON.stringify(payload), command.id);
  }
  fail(command: CommandRow, message: string) {
    this.finish(command, message, 'failed');
  }
  cancel(command: CommandRow, message: string) {
    this.finish(command, message, 'cancelled');
  }
  private finish(command: CommandRow, message: string, status: 'failed' | 'cancelled') {
    const payload = this.payload(command);
    this.store.transaction(() => {
      this.store.run('UPDATE commands SET status=?,error=? WHERE id=?', status, message, command.id);
      this.store.run('UPDATE activity_runs SET status=?,output=?,result=? WHERE command_id=?', status === 'cancelled' ? 'interrupted' : 'failed', message, JSON.stringify({ runtime_error: message }), command.id);
      this.store.run('UPDATE activity_threads SET listed=1 WHERE id=(SELECT activity_id FROM activity_runs WHERE command_id=?)', command.id);
      if (payload.messageId && !this.store.ledger.run(command.id)?.execution_id) this.store.run("UPDATE messages SET delivery='failed' WHERE id=?", payload.messageId);
      if (payload.questionReply) this.store.run("UPDATE ask_user_questions SET status='waiting' WHERE message_id=? AND status='submitting'", payload.questionReply);
      this.store.debug(command.owner, command.conversation_id, status === 'cancelled' ? 'delivery_cancelled' : 'delivery_failed', { commandId: command.id, requestId: payload.prepared?.requestId, executionId: this.store.ledger.run(command.id)?.execution_id, message });
      this.store.event(command.owner);
    });
  }
  retry(conversationId: string) {
    for (const command of this.store.all<CommandRow>("SELECT * FROM commands WHERE conversation_id=? AND status IN ('pending','uncertain','sent') AND error IS NOT NULL", conversationId)) {
      const payload = this.payload(command);
      if (payload.deliveryRecovery) payload.deliveryRecovery.nextCheckAt = 0;
      this.store.run('UPDATE commands SET payload=? WHERE id=?', JSON.stringify(payload), command.id);
    }
  }
}
