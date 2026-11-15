import { z } from 'zod';
import type { FeishuMessageQuestion } from '@blade-hq/agent-client';

export const cardActionEvent = z.object({
  type: z.literal('card.action.trigger'), platform: z.literal('feishu'), recipient_type: z.literal('bot'),
  connection_id: z.string().min(1), app_id: z.string().min(1), message_id: z.string().min(1),
  delivery_id: z.string().min(1), chat_id: z.string().min(1), sender_id: z.string().min(1),
  content: z.string(), reply_to_message_id: z.string().min(1),
  reference_scope: z.object({ connection_id: z.string(), app_id: z.string() }),
  action: z.object({ event_id: z.string().min(1), message_id: z.string(), question_id: z.string(), option_id: z.string(), label: z.string() }),
}).passthrough();
export type CardActionEvent = z.infer<typeof cardActionEvent>;
export function questionMessage(id: string, content: string, definition?: string | null): { text: string; question?: FeishuMessageQuestion; card_callback_enabled: false } {
  if (!definition) return { text: content, card_callback_enabled: false };
  const { questions } = JSON.parse(definition) as { questions: { question: string; multiSelect?: boolean; options: {label:string;description?:string}[] }[] };
  const text = `${questions.map(q => [q.question, ...q.options.map(o=>`• ${o.label}${o.description ? `：${o.description}` : ''}`), q.multiSelect ? '可选择多项。' : '请选择一项。'].join('\n')).join('\n\n')}\n\n请引用这条问题消息回复。`;
  // SW has one single-choice question per message. Compound/multi-select PA
  // questions retain all text and use the existing quoted-answer path.
  const q = questions.length === 1 && !questions[0].multiSelect ? questions[0] : undefined;
  const question = q && q.options.length > 0 && q.options.length <= 20 && q.options.every(o=>Array.from(o.label).length<=200)
    ? { id, options: q.options.map((o,i)=>({id:String(i),label:o.label})) } : undefined;
  return { text, question, card_callback_enabled: false };
}
export function selectedCardAnswer(payload: CardActionEvent, question?: FeishuMessageQuestion) {
  if (!question || payload.action.message_id !== payload.reply_to_message_id || payload.action.question_id !== question.id
    || !question.options.some(o=>o.id===payload.action.option_id && o.label===payload.action.label)) throw new Error('点击与原提问不匹配');
  return { selections: { 0: [Number(payload.action.option_id)] }, custom: {} };
}

export function textParts(text: string): { text: string }[] {
  const parts: { text: string }[] = [];
  let start = 0;
  let offset = 0;
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > 60000) {
      parts.push({ text: text.slice(start, offset) });
      start = offset;
      bytes = 0;
    }
    offset += character.length;
    bytes += size;
  }
  if (offset > start) parts.push({ text: text.slice(start) });
  return parts.filter(part => part.text.trim());
}
