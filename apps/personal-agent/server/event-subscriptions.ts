import { Goals, goalSummary } from './goals.js';
import { z } from 'zod';
import { requireWaitRecipient } from './schedules.js';
import { Store, id, now } from './store.js';
import { executeModLogic } from './mod-execution.js';
import type { InboundEvent } from './event-payload.js';

export const subscriptionInput = z.object({
  recipientConversationId: z.uuid(), sourceRef: z.string().trim().min(1).max(200).describe('subscription_list 返回的 sources[].sourceRef 原值；接收入口名称与消息来源是两个字段'),
  workRefs: z.object({ goalId: z.uuid().optional(), taskId: z.uuid().optional(), actionId: z.uuid().optional(), activityId: z.uuid().optional(), waitId: z.uuid().optional() }).default({}),
  condition: z.object({ code: z.string().max(128000).optional(), semantic: z.string().trim().min(1).max(2000).optional() }).default({}),
  enabled: z.boolean().default(true),
});
export type Subscription = z.output<typeof subscriptionInput> & { id: string; revision: number };
export const eventDecision = z.object({ match: z.boolean(), reason: z.string().max(1000) });
type Decision = z.output<typeof eventDecision> & { usage?: unknown };
export type PendingEvent = { id: number; source: string; receivedAtMs: number; event: InboundEvent };
export interface EventRoute { subscriptionId: string; revision: number; recipientConversationId: string; workRefs: Subscription['workRefs']; item: PendingEvent }

export class EventSubscriptions {
  constructor(private store: Store, private semantic: (owner: string, condition: string, event: InboundEvent, goal?: string) => Promise<Decision>) {

  }
  sources(owner: string) {
    return this.store.all<{sourceRef: string; lastReceivedAt: string}>('SELECT push_source AS sourceRef,MAX(created_at) AS lastReceivedAt FROM channel_events WHERE owner=? AND push_source IS NOT NULL GROUP BY push_source ORDER BY lastReceivedAt DESC', owner);
  }
  list(owner: string): Subscription[] {
    return this.store.all<{id: string; value: string; revision: number}>('SELECT * FROM event_subscriptions WHERE owner=? ORDER BY rowid', owner).map(row => ({ ...JSON.parse(row.value), id: row.id, revision: row.revision }));
  }
  save(owner: string, value: z.input<typeof subscriptionInput>, subscriptionId?: string, expectedRevision = 0) {
    const input = subscriptionInput.parse(value);
    const recipient = this.store.conversation(input.recipientConversationId);
    if (!recipient || recipient.owner !== owner || recipient.role !== 'main') throw new Error('接收者须为当前用户的管家');
    if (input.workRefs.goalId && !this.store.get('SELECT id FROM goals WHERE owner=? AND id=?', owner, input.workRefs.goalId)) throw new Error('目标不存在');
    if (input.workRefs.taskId) {
      const task = this.store.task(owner, input.workRefs.taskId);
      if (!task || task.requesterConversationId && task.requesterConversationId !== recipient.id) throw new Error('工作与接收者不对应');
    }
    if (input.workRefs.waitId) requireWaitRecipient(this.store, owner, input.workRefs.waitId, recipient.id);
    if (input.workRefs.actionId && !this.store.get('SELECT id FROM goal_actions WHERE id=? AND owner=?', input.workRefs.actionId, owner)) throw new Error('目标行动不存在');
    if (input.workRefs.activityId && !this.store.get('SELECT id FROM activity_threads WHERE id=? AND owner=?', input.workRefs.activityId, owner)) throw new Error('工作活动不存在');
    const previous = subscriptionId ? this.list(owner).find(rule => rule.id === subscriptionId) : undefined;
    if (subscriptionId && !previous || (previous?.revision ?? 0) !== expectedRevision) throw new Error('订阅已变化，请读取当前修订');
    const key = subscriptionId ?? id();
    this.store.run('INSERT INTO event_subscriptions VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,revision=excluded.revision', key, owner, JSON.stringify(input), expectedRevision + 1);
    this.store.run('UPDATE event_decisions SET retry_at=0 WHERE owner=? AND subscription_id=? AND command_id IS NULL', owner, key);
    this.store.event(owner, 'channel');
    return { ...input, id: key, revision: expectedRevision + 1 };
  }
  decisions(owner: string, subscriptionId?: string) {
    return this.store.all('SELECT * FROM event_decisions WHERE owner=? AND (? IS NULL OR subscription_id=?) ORDER BY event_id DESC LIMIT 50', owner, subscriptionId ?? null, subscriptionId ?? null);
  }
  settle(owner: string, pending: PendingEvent[]) {
    for (const item of pending) {
      const configured = this.list(owner).filter(rule => rule.sourceRef === item.source);
      const rules = configured.length ? configured : [{ id: 'default', revision: 0 }];
      const decisions = rules.map(rule => this.store.get<{revision: number; command_id: string | null; matched: number}>('SELECT revision,command_id,matched FROM event_decisions WHERE owner=? AND event_id=? AND subscription_id=?', owner, item.id, rule.id));
      if (decisions.some((decision, index) => !decision || !decision.command_id && (decision.revision !== rules[index].revision || decision.matched !== 0))) continue;
      const commands = decisions.flatMap(decision => decision?.command_id ? [decision.command_id] : []);
      this.store.run("UPDATE channel_events SET status=?,batch_key=?,reason=? WHERE id=? AND owner=? AND status='pending'", commands.length ? 'routed' : 'dropped', commands[0] ?? null, commands.length ? '已按事件订阅投递' : '未命中启用条件', item.id, owner);
    }
  }
  private async codeDecision(code: string, condition: string, event: InboundEvent, signal?: AbortSignal) {
    const output = await executeModLogic(code, { event: { ...event, raw: null }, condition }, signal);
    return typeof output === 'boolean' ? { match: output, reason: '代码条件' } : eventDecision.parse(output);
  }
  async trial(owner: string, sourceRef: string, condition: Subscription['condition'], signal?: AbortSignal) {
    if (!condition.code) return undefined;
    const samples = this.store.recentSourceEvents(owner, sourceRef, 5);
    const results = [];
    for (const sample of samples) {
      try { results.push({ eventId: sample.id, messageId: sample.event.messageId, content: sample.event.content, ...await this.codeDecision(condition.code, condition.semantic ?? '', sample.event, signal) }); }
      catch (error) { throw new Error(`代码条件试跑失败（事件 ${sample.id}）：${error instanceof Error ? error.message : String(error)}`); }
    }
    return { results, note: samples.length ? '已使用该来源最近的真实事件试跑代码条件；语义条件在正式路由时判断。' : '该来源还没有样本，已跳过试跑。' };
  }
  async evaluate(owner: string, rule: Pick<Subscription,'condition'|'enabled'> & Partial<Pick<Subscription,'workRefs'>>, event: InboundEvent): Promise<Decision> {
    const { raw: _raw, ...metadata } = event;
    const safeEvent = { ...metadata, raw: null };
    if (!rule.enabled) return { match: false, reason: '订阅已暂停' };
    if (rule.condition.code) {
      const decision = await this.codeDecision(rule.condition.code, rule.condition.semantic ?? '', safeEvent);
      if (!decision.match) return decision;
    }
    return rule.condition.semantic ? this.semantic(owner, rule.condition.semantic, safeEvent, rule.workRefs?.goalId ? goalSummary(new Goals(this.store).get(owner, rule.workRefs.goalId)).join('\n') : undefined) : { match: true, reason: '来源与代码条件匹配' };
  }
  async routes(owner: string, pending: PendingEvent[]): Promise<EventRoute[]> {
    const routes: EventRoute[] = [];
    for (const item of pending) {
      const configured = this.list(owner).filter(rule => rule.sourceRef === item.source);
      const rules: Subscription[] = configured.length ? configured : [{ id: 'default', revision: 0, recipientConversationId: this.store.main(owner).id, sourceRef: item.source, workRefs: {}, condition: {}, enabled: true }];
      for (const rule of rules) {
        const cached = this.store.get<{ revision: number; matched: number; command_id: string | null }>('SELECT revision,matched,command_id FROM event_decisions WHERE owner=? AND event_id=? AND subscription_id=?', owner, item.id, rule.id);
        if (cached?.command_id) continue;
        let match = cached?.revision === rule.revision && cached.matched >= 0 ? !!cached.matched : undefined;
        if (match === undefined) {
          const start = Date.now();
          let result: Decision;
          let error: unknown;
          const goal = rule.workRefs.goalId ? this.store.get<{ status: string }>('SELECT status FROM goals WHERE owner=? AND id=?', owner, rule.workRefs.goalId) : undefined;
          try { result = goal && goal.status !== 'active' ? { match: false, reason: '目标已暂停或结束' } : { ...await this.evaluate(owner, rule, item.event) }; eventDecision.parse(result); }
          catch (failure) { error = failure; result = { match: false, reason: failure instanceof Error ? failure.message.slice(0,1000) : '过滤失败' }; }
          // Filtering may await a model while the user changes a subscription or resets PA.
          if (!this.store.conversation(rule.recipientConversationId) || rule.id !== 'default' && !this.list(owner).some(current => current.id === rule.id && current.revision === rule.revision)) continue;
          this.store.run(`INSERT INTO event_decisions(owner,event_id,subscription_id,revision,recipient_id,matched,reason,implementation,duration_ms,usage,command_id,created_at,retry_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(event_id,subscription_id) DO UPDATE SET revision=excluded.revision,recipient_id=excluded.recipient_id,matched=excluded.matched,reason=excluded.reason,duration_ms=excluded.duration_ms,usage=excluded.usage,created_at=excluded.created_at,retry_at=excluded.retry_at`, owner, item.id, rule.id, rule.revision, rule.recipientConversationId, error ? -1 : Number(result.match), result.reason, 'quickjs-v1/llm-tool-v1', Date.now()-start, result.usage ? JSON.stringify(result.usage) : null, null, now(), error ? Date.now()+30_000 : 0);
          if (error) continue;
          match = result.match;
        }
        if (match) routes.push({ subscriptionId: rule.id, revision: rule.revision, recipientConversationId: rule.recipientConversationId, workRefs: rule.workRefs, item });
      }
    }
    const current = this.list(owner);
    return routes.filter(route => {
      const rule = current.find(rule => rule.id === route.subscriptionId);
      if (route.subscriptionId === 'default' ? current.some(rule => rule.sourceRef === route.item.source) : !rule?.enabled || rule.revision !== route.revision) return false;
      if (!this.store.conversation(route.recipientConversationId)) return false;
      const goal = this.store.get<{status: string}>('SELECT status FROM goals WHERE owner=? AND id=?', owner, route.workRefs.goalId ?? null);
      if (goal && goal.status !== 'active') {
        this.store.run("UPDATE event_decisions SET matched=0,reason='目标已暂停或结束' WHERE event_id=? AND subscription_id=? AND command_id IS NULL", route.item.id, route.subscriptionId);
        return false;
      }
      return true;
    });
  }
}
