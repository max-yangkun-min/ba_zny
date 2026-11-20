import { contextText } from './context-text.js';
import type { ContextAttachment, ContextSource, ToolProviderOptions } from '@blade-hq/agent-client';
import type { Store, CommandRow, ConversationRow } from './store.js';
import { INTERFACE_CONTEXT_ID, inputContextSource } from './interface-context.js';
import { contextSummary, modelContextAttachments, prepareContextAttachments } from './context-summary.js';
import { resolveInputTime } from './input-time.js';
import type { Schedules } from './schedules.js';
import { workbenchContext } from './workbench-links-api.js';

const dynamicIds = new Set([
  'pa:user-memory', 'pa:current-matters', 'pa:ui-events',
  'pa:interface-business-data', 'pa:workbench-links',
]);
type ReadContext = NonNullable<ToolProviderOptions['getContext']>;

export function executionSources(conversation: ConversationRow, command: CommandRow): ContextSource[] {
  return conversation.role === 'assistant' ? [] : [{ source: 'session:personal-assistant', arguments: { commandId: command.id } }];
}

// Explicit documents/device information belong to the frozen input. Application
// state is read separately at actual consumption and never enters its digest.
export function frozenInputAttachments(conversation: ConversationRow, attachments: ContextAttachment[] = []) {
  return modelContextAttachments(prepareContextAttachments(conversation.role === 'assistant' ? attachments : attachments.filter(item => !dynamicIds.has(item.id))));
}

export async function readExecutionContext(store: Store, _schedules: Schedules, conversation: ConversationRow, args: Record<string, unknown>, context: Parameters<ReadContext>[1]): Promise<ContextAttachment[]> {
  const command = typeof args.commandId === 'string' ? store.get<CommandRow>('SELECT * FROM commands WHERE id=? AND owner=? AND conversation_id=?', args.commandId, conversation.owner, conversation.id) : undefined;
  if (context.sessionId !== conversation.ba_id || command && context.requestId !== command.id) throw new Error('输入的上下文来源不匹配');
  if (conversation.role === 'assistant') return [];
  if (!command) {
    const originalExists = typeof args.commandId === 'string' && store.get('SELECT id FROM commands WHERE id=?', args.commandId);
    if (originalExists) throw new Error('输入的上下文来源不匹配');
    if (conversation.role !== 'main') return [];
    const sources = [store.memory.context(conversation.owner)];
    const workbench = workbenchContext(store, conversation.owner);
    if (workbench.action !== 'remove' || context.previous?.[workbench.id]) sources.push(workbench);
    return sources;
  }
  const payload = JSON.parse(command.payload) as { contextAttachments?: ContextAttachment[]; receivedAt?: string; timeZone?: string };
  const { timeZone } = resolveInputTime({ receivedAt: context.receivedAt ?? payload.receivedAt, timeZone: context.timeZone ?? payload.timeZone }, command.created_at, conversation.role === 'main' ? 'Asia/Shanghai' : 'UTC');
  const original = inputContextSource(payload.contextAttachments ?? []);
  const sources: ContextAttachment[] = [interfaceBusinessData(store, command.owner, original)];
  if (conversation.role === 'main') {
    const after = context.previous?.['pa:ui-events']?.through;
    sources.push(store.memory.context(command.owner), store.uiEvents.executionContext(command.owner, timeZone, typeof after === 'number' && Number.isSafeInteger(after) && after >= 0 ? after : 0));
    const workbench = workbenchContext(store, command.owner);
    if (workbench.action !== 'remove' || context.previous?.[workbench.id]) sources.push(workbench);
  }
  // Frozen input metadata is already in the send; the dynamic query owns only
  // execution-time business state and must not remove that frozen source.
  return modelContextAttachments(prepareContextAttachments(sources).filter(item => item.id !== INTERFACE_CONTEXT_ID));
}

function interfaceBusinessData(store: Store, owner: string, original?: ContextAttachment): ContextAttachment {
  const mod = original?.data?.mod as { id: string; revision: number; draftId?: string; instances?: Array<{ id: string; component: string; version: number; dataSource?: string }> } | null | undefined;
  if (!mod?.instances?.length) return { id: 'pa:interface-business-data', label: '关联界面的执行时业务数据', content: '', action: 'remove' };
  const panels = (mod.instances).map(instance => ({ instanceId: instance.id, component: instance.component, version: instance.version,
    data: instance.dataSource ? store.modData.read(owner, instance.dataSource, mod?.draftId ? `preview:${mod.draftId}` : 'live') : null }));
  return { id: 'pa:interface-business-data', label: '关联界面的执行时业务数据', update_format: 'diff', action: 'restore',
    content: contextSummary(`以下数据在这条输入实际执行时读取。界面、组件及实例仍使用原输入选择的固定版本；这里不表示用户当前浏览器页面。\n${contextText({ mod: { id: mod.id, revision: mod.revision, ...(mod.draftId ? { draftId: mod.draftId } : {}) }, panels })}`,
      '完整数据用原请求来源的 mod_view_read 和 mod_data_read 查询，不要切换到当前界面或另一个数据范围。'),
    data: { mod: mod ? { id: mod.id, revision: mod.revision, draftId: mod.draftId } : null, panels: panels.map(panel => ({ instanceId: panel.instanceId, component: panel.component, version: panel.version, dataSource: panel.data?.id, dataRevision: panel.data?.revision, scope: panel.data?.scope })) } };
}
