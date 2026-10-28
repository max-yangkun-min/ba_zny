import type { Attachment } from '../shared/types.js';
import type { Store } from './store.js';
import { messageText } from './message-content.js';

const CONTEXT_LIMIT = 12000;
const MESSAGE_LIMIT = 4000;
const xml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function block(tag: string, role: string, text: string, limit: number) {
  const open = `<${tag} role="${role}">\n`;
  const close = `\n</${tag}>`;
  const budget = Math.max(0, limit - open.length - close.length - 1);
  const suffix = '\n[内容截断]';
  let content = '';
  let consumed = 0;
  // Budget complete escaped characters; never split an XML entity or surrogate pair.
  for (const character of text) {
    const escaped = xml(character);
    if (consumed + character.length > MESSAGE_LIMIT || content.length + escaped.length > budget - suffix.length) break;
    content += escaped;
    consumed += character.length;
  }
  if (consumed < text.length) content += suffix;
  return open + content + close;
}

/** Freeze user-visible context with the title command, before inserting this input. */
export function titleInput(store: Store, owner: string, input: { content: string; attachments: Attachment[]; replyTo?: string }) {
  const context: string[] = [];
  const open = '<conversation_context>\n';
  const close = '\n</conversation_context>';
  let remaining = CONTEXT_LIMIT - open.length - close.length;
  if (input.replyTo) {
    const quoted = store.message(owner, input.replyTo);
    if (quoted) {
      const files = JSON.parse(quoted.attachments) as Attachment[];
      const text = [store.messageText(owner, quoted.id), ...files.map(file => `附件：${file.name}`)].filter(Boolean).join('\n');
      const reference = block('quoted_message', quoted.role, text, Math.min(MESSAGE_LIMIT, remaining));
      context.push(reference);
      remaining -= reference.length + 1;
    }
  }
  const messages: string[] = [];
  const history = store.messages(owner, undefined, 24);
  let first = history.length;
  let turns = 0;
  while (first > 0) {
    first--;
    if (history[first].role === 'user' && ++turns === 3) break;
  }
  for (const message of history.slice(first).reverse()) {
    if (remaining < 100) break;
    if (message.id === input.replyTo) continue;
    const text = [messageText(message), ...message.attachments.map(file => `附件：${file.name}`)].filter(Boolean).join('\n');
    if (!text.trim()) continue;
    const rendered = block('message', message.role, text, Math.min(MESSAGE_LIMIT, remaining));
    messages.unshift(rendered);
    remaining -= rendered.length + 1;
  }
  context.unshift(...messages);
  return `${open}${context.join('\n') || '（无上文）'}${close}\n\n# 本轮用户输入\n\n${input.content || '（无文字输入）'}\n\n# 本轮附件\n\n${input.attachments.map(file => `- ${file.name}（${file.mime}）`).join('\n') || '无。'}`;
}
