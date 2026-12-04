import { formatAskUserAnswer } from '@blade-hq/agent-client';
import type { AskUserQuestionCard, ConfirmationDefinition, ConfirmationResponse } from '../shared/types.js';
import { cardText, type CardDefinition, type MessageCard } from '../shared/cards.js';

/** Keep the same card meaning in quoted replies, work records and task receipts. */
export function messageText(message: { content: string; confirmation?: ConfirmationDefinition & { response?: ConfirmationResponse | null }; askUserQuestion?: AskUserQuestionCard; card?: { definition: CardDefinition; card: MessageCard } }): string {
  const question = message.askUserQuestion;
  if (question) return [
    ...question.questions.map(q => `${q.question}\n${q.options.map(option => `- ${option.label}${option.description ? `：${option.description}` : ''}`).join('\n')}`),
    ...(question.status === 'answered' && question.answer ? [formatAskUserAnswer(question, question.answer)] : []),
  ].join('\n');
  const card = message.confirmation;
  if (!card) {
    // Other channels only ever see the card's text projection.
    if (!message.card) return message.content;
    return [message.content, cardText(message.card.definition, message.card.card.data, message.card.card.response)].filter(Boolean).join('\n\n');
  }
  return [
    `确认事项：${card.title}`,
    message.content,
    `可选操作：\n${card.options.map(option => `- ${option.label}（${option.value}）${option.description ? `：${option.description}` : ''}`).join('\n')}`,
    ...(card.response ? [`处理结果：${card.response.label}（${card.response.value}）`] : []),
  ].filter(Boolean).join('\n');
}
