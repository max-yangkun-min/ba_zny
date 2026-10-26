import { formatAskUserAnswer } from '@blade-hq/agent-client';
import type { AskUserQuestionCard, ConfirmationDefinition, ConfirmationResponse } from '../shared/types.js';

/** Keep the same card meaning in quoted replies, work records and task receipts. */
export function messageText(message: { content: string; confirmation?: ConfirmationDefinition & { response?: ConfirmationResponse | null }; askUserQuestion?: AskUserQuestionCard }): string {
  const question = message.askUserQuestion;
  if (question) return [
    ...question.questions.map(q => `${q.question}\n${q.options.map(option => `- ${option.label}${option.description ? `：${option.description}` : ''}`).join('\n')}`),
    ...(question.status === 'answered' && question.answer ? [formatAskUserAnswer(question, question.answer)] : []),
  ].join('\n');
  const card = message.confirmation;
  if (!card) return message.content;
  return [
    `确认事项：${card.title}`,
    message.content,
    `可选操作：\n${card.options.map(option => `- ${option.label}（${option.value}）${option.description ? `：${option.description}` : ''}`).join('\n')}`,
    ...(card.response ? [`处理结果：${card.response.label}（${card.response.value}）`] : []),
  ].filter(Boolean).join('\n');
}

export interface ContentAttachment {
  kind: 'file' | 'image';
  key: string;
  name: string;
}

export function parseAttachments(content: string): ContentAttachment[] {
  const found: ContentAttachment[] = [];
  for (const match of content.matchAll(/<(file|image)\b([^>]*)\/?>/g)) {
    const kind = match[1] as 'file' | 'image';
    const attrs = match[2];
    const key = /\bkey="([^"]+)"/.exec(attrs)?.[1];
    if (!key) continue;
    found.push({ kind, key, name: /\bname="([^"]+)"/.exec(attrs)?.[1] ?? key });
  }
  return found;
}
