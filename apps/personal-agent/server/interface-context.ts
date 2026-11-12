import type { ContextAttachment } from '@blade-hq/agent-client';
import type { Store } from './store.js';

export const INTERFACE_CONTEXT_ID = 'pa:input-interface';
export function interfaceContext(store: Store, owner: string, input: { replyTo?: string; modContext?: ContextAttachment; page?: 'chat' | 'artifacts' | 'schedules' }): ContextAttachment {
  const quote = input.replyTo ? store.messageText(owner, input.replyTo) : undefined;
  const data = input.modContext?.data ?? { mod: null };
  const mod = data.mod as { id: string; name: string; revision: number } | null;
  return {
    id: INTERFACE_CONTEXT_ID, label: '用户发这条消息时的界面', update_format: 'diff',
    content: ['## 用户发这条消息时的界面',
      `- 当前页面：${input.page ? ({chat:'对话',artifacts:'文件',schedules:'定时任务'})[input.page] : '未提供'}`,
      `- 打开的工作界面：${mod ? `${mod.name}（${mod.id}，版本 ${mod.revision}），当前选择：${JSON.stringify(data.states ?? {})}` : '无'}`,
      `- 引用的消息：${quote !== undefined ? `${Array.from(quote).slice(0, 1000).join('')}${Array.from(quote).length > 1000 ? '…' : ''}（${input.replyTo}）` : '无'}`,
    ].join('\n'),
    data: { ...data, page: input.page ?? null, quotedMessageId: input.replyTo ?? null },
  };
}
