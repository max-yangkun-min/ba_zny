import type { ContextAttachment } from "@blade-hq/agent-client";
import type { Task } from '../shared/types.js';
import { Store, id, now } from './store.js';
import { DEVICE_CONTEXT_ID } from '../shared/device.js';

export interface DelegationPort {
  delegate(owner: string, input: { title: string; instruction: string; attachments?: string[]; contextAttachments?: ContextAttachment[] }): Task;
  get(owner: string, taskId: string): Task | undefined;
  append(owner: string, taskId: string, instruction: string, attachments?: string[]): Task;
  stop(owner: string, taskId: string): Task;
}
export class NaiveDelegation implements DelegationPort {
  constructor(private store: Store, private wake: () => void) {}
  private deviceContext(owner: string): ContextAttachment[] {
    const source = this.store.ledger.source.getStore();
    const command = source && this.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=? AND owner=?', source.commandId, owner);
    return command ? (JSON.parse(command.payload).contextAttachments ?? []).filter((c: ContextAttachment) => c.id === DEVICE_CONTEXT_ID) : [];
  }
  delegate(owner: string, input: { title: string; instruction: string; attachments?: string[]; contextAttachments?: ContextAttachment[] }) {
    this.requireFiles(owner, input.attachments ?? []);
    const taskId = id(); const stamp = now();
    this.store.run('INSERT INTO tasks(id,owner,title,instruction,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', taskId, owner, input.title, input.instruction, 'queued', stamp, stamp);
    const conversation = this.store.createConversation(owner, input.title, taskId);
    const contextAttachments = [...(input.contextAttachments ?? []).filter(c => c.id !== DEVICE_CONTEXT_ID), ...this.deviceContext(owner)];
    this.store.command(owner, conversation.id, 'instruction', { content: input.instruction, attachments: input.attachments ?? [], ...(contextAttachments.length ? { contextAttachments } : {}) });
    this.store.debug(owner, conversation.id, 'delegated', { taskId, instruction: input.instruction });
    this.store.event(owner); this.wake(); return this.get(owner, taskId)!;
  }
  get(owner: string, taskId: string) { return this.store.task(owner, taskId); }
  append(owner: string, taskId: string, instruction: string, attachments: string[] = []) {
    this.requireFiles(owner, attachments);
    const task = this.require(owner, taskId);
    if (task.status === 'stopping' || task.status === 'stopped') throw new Error('任务已停止，不能追加');
    const conversation = this.store.get<{ id: string }>('SELECT id FROM conversations WHERE owner=? AND task_id=?', owner, taskId)!;
    this.store.run('UPDATE tasks SET generation=generation+1,status=?,error=NULL,updated_at=? WHERE owner=? AND id=?', 'queued', now(), owner, taskId);
    const contextAttachments = this.deviceContext(owner);
    this.store.command(owner, conversation.id, 'instruction', { content: instruction, attachments, ...(contextAttachments.length ? { contextAttachments } : {}) });
    this.store.debug(owner, conversation.id, 'appended', { instruction });
    this.store.event(owner); this.wake(); return this.get(owner, taskId)!;
  }
  stop(owner: string, taskId: string) {
    const task = this.require(owner, taskId);
    if (task.status === 'stopped') return task;
    this.store.setTask(owner, taskId, 'stopping'); this.wake(); return this.get(owner, taskId)!;
  }
  private requireFiles(owner: string, files: string[]) { for (const fileId of files) if (!this.store.file(owner, fileId)) throw new Error('附件不存在'); }
  private require(owner: string, taskId: string) {
    const task = this.get(owner, taskId); if (!task) throw new Error('任务不存在'); return task;
  }
}
