import type { ContextAttachment } from '@blade-hq/agent-client';
import type { Attachment } from '../shared/types.js';
import type { MessageOperationTarget } from '../shared/device.js';
import type { ModSelection } from '../shared/mod.js';
import type { ConversationRow, Store } from './store.js';

export function queueUserInput(store: Store, conversation: ConversationRow, input: {
  ownerInput?: boolean; messageId: string; content: string; attachments: Attachment[]; replyTo?: string;
  contextAttachments: ContextAttachment[]; modSource?: ModSelection;
  modContext?: ContextAttachment; operationTarget?: MessageOperationTarget;
  receivedAt?: string; timeZone?: string;
}) {
  const write = () => {
    if (store.message(conversation.owner, input.messageId)) throw new Error('此输入已保存');
    store.insertMessage(conversation.owner, 'user', input.content, input.attachments, {
      messageId: input.messageId, source: conversation.role === 'assistant' ? conversation.id : undefined,
      replyTo: input.replyTo, modContext: input.modContext, operationTarget: input.operationTarget,
    });
    const commandId = store.command(conversation.owner, conversation.id, 'user', {
      ownerInput: input.ownerInput === true, content: input.content, attachments: input.attachments.map(file => file.id),
      messageId: input.messageId, replyTo: input.replyTo, modSource: input.modSource ?? null,
      ...(input.receivedAt ? { receivedAt: input.receivedAt } : {}),
      ...(input.timeZone ? { timeZone: input.timeZone } : {}),
      contextAttachments: input.contextAttachments,
    });
    store.event(conversation.owner);
    return commandId;
  };
  return store.inTransaction ? write() : store.transaction(write);
}
