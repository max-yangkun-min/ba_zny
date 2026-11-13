import { inputModContext } from './mod-store.js';
import { INPUT_TIME_CONTEXT_ID, resolveInputTime } from './input-time.js';
import { MOD_CONTEXT_ID } from '../shared/mod.js';
import type { ContextAttachment } from "@blade-hq/agent-client";
import type { Task } from '../shared/types.js';
import { Store, id, now } from './store.js';
import { DEVICE_CONTEXT_ID } from '../shared/device.js';

export interface DelegationPort {
  delegate(owner: string, input: { title: string; instruction: string; requesterConversationId?: string; attachments?: string[]; contextAttachments?: ContextAttachment[] }): Task;
  get(owner: string, taskId: string): Task | undefined;
  append(owner: string, taskId: string, instruction: string, attachments?: string[], activityId?: string): Task;
  stop(owner: string, taskId: string): Task;
}
export class NaiveDelegation implements DelegationPort {
  constructor(private store: Store, private wake: () => void) {}
  private sourceCommand(owner: string) {
    const activityId = this.store.ledger.source.getStore()?.activityId;
    const original = activityId && this.store.get<{ id: string; content: string; payload: string; created_at: string }>(`SELECT m.id,m.content,c.payload,c.created_at FROM activity_runs r JOIN commands c ON c.id=r.command_id JOIN messages m ON m.id=json_extract(c.payload,'$.messageId') AND m.owner=c.owner AND m.role='user' AND m.content=json_extract(c.payload,'$.content')
      WHERE r.owner=? AND r.activity_id=? AND r.execution_id IS NOT NULL AND c.kind IN ('user','answer') ORDER BY m.sequence DESC LIMIT 1`, owner, activityId);
    const activeId = this.store.ledger.source.getStore()?.commandId;
    const active = activeId ? this.store.get<{ payload: string; created_at: string }>('SELECT payload,created_at FROM commands WHERE id=? AND owner=?', activeId, owner) : undefined;
    return { original, active };
  }
  private inputTime(owner: string): { receivedAt?: string; timeZone?: string } {
    const { original, active } = this.sourceCommand(owner);
    const target = original ?? active;
    if (!target) return {};
    const parsed = JSON.parse(target.payload) as { receivedAt?: unknown; timeZone?: unknown; contextAttachments?: ContextAttachment[] };
    const hasExplicit = typeof parsed.receivedAt === 'string' || typeof parsed.timeZone === 'string' || parsed.contextAttachments?.some(c => c.id === INPUT_TIME_CONTEXT_ID);
    if (!hasExplicit) return {};
    return resolveInputTime(parsed, target.created_at);
  }
  private inputContext(owner: string): ContextAttachment[] {
    const { original } = this.sourceCommand(owner);
    const commandId = this.store.ledger.source.getStore()?.commandId;
    const external = commandId ? this.store.origins.context(owner, commandId) : [];
    return [...external, ...(original ? [{ id: 'pa:user-request', label: '本次用户原话（业务依据，执行范围以当前委派为准）', content: original.content, data: { messageId: original.id } }] : []), ...this.store.inputContexts(owner).filter(c => c.id === DEVICE_CONTEXT_ID || c.id.startsWith('schedule:')), ...[inputModContext(this.store.inputContexts(owner))].filter((c): c is ContextAttachment => !!c)];
  }
  delegate(owner: string, input: { title: string; instruction: string; requesterConversationId?: string; attachments?: string[]; contextAttachments?: ContextAttachment[] }) {
    this.requireFiles(owner, input.attachments ?? []);
    const sourceId = input.requesterConversationId ?? this.store.get<{ conversation_id: string }>('SELECT conversation_id FROM commands WHERE id=?', this.store.ledger.source.getStore()?.commandId ?? '')?.conversation_id ?? this.store.main(owner).id;
    const requester = this.store.conversation(sourceId);
    if (!requester || requester.owner !== owner || requester.role !== 'main') throw new Error('委派来源无效');
    const taskId = id(); const stamp = now();
    this.store.run('INSERT INTO tasks(id,owner,title,instruction,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', taskId, owner, input.title, input.instruction, 'queued', stamp, stamp);
    this.store.run('UPDATE tasks SET requester_conversation_id=? WHERE id=?', sourceId, taskId);
    const conversation = this.store.createConversation(owner, input.title, taskId);
    const source = this.inputContext(owner);
    const time = this.inputTime(owner);
    const contextAttachments = [...(input.contextAttachments ?? []).filter(c => c.id !== 'pa:original-external-material' && c.id !== 'pa:user-request' && c.id !== INPUT_TIME_CONTEXT_ID && c.id !== DEVICE_CONTEXT_ID && (c.id !== MOD_CONTEXT_ID || !source.some(s => s.id === MOD_CONTEXT_ID))), ...source];
    this.store.command(owner, conversation.id, 'instruction', { content: input.instruction, attachments: input.attachments ?? [], ...time, ...(contextAttachments.length ? { contextAttachments } : {}) });
    this.store.debug(owner, conversation.id, 'delegated', { taskId, instruction: input.instruction });
    this.store.event(owner); this.wake(); return this.get(owner, taskId)!;
  }
  get(owner: string, taskId: string) { return this.store.task(owner, taskId); }
  append(owner: string, taskId: string, instruction: string, attachments: string[] = [], activityId?: string) {
    this.requireFiles(owner, attachments);
    const task = this.require(owner, taskId);
    if (task.status === 'stopping' || task.status === 'stopped') throw new Error('任务已停止，不能追加');
    const conversation = this.store.get<{ id: string }>('SELECT id FROM conversations WHERE owner=? AND task_id=?', owner, taskId)!;
    this.store.run('UPDATE tasks SET generation=generation+1,status=?,error=NULL,updated_at=? WHERE owner=? AND id=?', 'queued', now(), owner, taskId);
    const contextAttachments = this.inputContext(owner);
    const time = this.inputTime(owner);
    this.store.command(owner, conversation.id, 'instruction', { content: instruction, attachments, ...time, ...(activityId ? { activityId } : {}), ...(contextAttachments.length ? { contextAttachments } : {}) });
    this.store.debug(owner, conversation.id, 'appended', { instruction });
    this.store.event(owner); this.wake(); return this.get(owner, taskId)!;
  }
  stop(owner: string, taskId: string) {
    const task = this.require(owner, taskId);
    if (!['queued', 'running', 'waiting', 'stopping'].includes(task.status)) return task;
    this.store.setTask(owner, taskId, 'stopping'); this.wake(); return this.get(owner, taskId)!;
  }
  private requireFiles(owner: string, files: string[]) { for (const fileId of files) if (!this.store.file(owner, fileId)) throw new Error('附件不存在'); }
  private require(owner: string, taskId: string) {
    const task = this.get(owner, taskId); if (!task) throw new Error('任务不存在'); return task;
  }
}
