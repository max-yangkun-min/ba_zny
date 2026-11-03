import { AskUserQuestionBlock } from '@blade-hq/agent-react/questions';
import type { AskUserAnswerData } from '@blade-hq/agent-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import type { AskUserQuestionCard as QuestionCard, Snapshot } from '../shared/types';
import { api } from './api';
import type { ModSelection } from '../shared/mod';
import { messageDevice } from './Desktop';

export default function AskUserQuestionCard({ messageId, question, getInterface }: { messageId: string; question: QuestionCard; getInterface: () => { goalId?: string; mod?: ModSelection } }) {
  const client = useQueryClient();
  // History pages live outside the latest snapshot. Read the same live question
  // state for both old and new messages, including answers from another window.
  const state = useQuery({ queryKey: ['question', messageId], queryFn: () => api.question.query({ messageId }) });
  const current = state.data === null ? { ...question, status: 'closed' as const } : state.data ?? question;
  const answer = useMutation({
    mutationFn: async (value: AskUserAnswerData) => api.answerQuestion.mutate({ messageId, ...getInterface(), answer: value, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, device: await messageDevice() }),
    onMutate: () => client.cancelQueries({ queryKey: ['question', messageId] }),
    onSuccess: result => {
      client.setQueryData(['question', messageId], result.question);
      client.setQueryData<Snapshot>(['snapshot'], snapshot => snapshot && ({ ...snapshot,
        messages: snapshot.messages.map(message => message.id === messageId ? { ...message, askUserQuestion: result.question } : message),
      }));
      void client.invalidateQueries({ queryKey: ['snapshot'] });
    },
    onError: () => { void client.invalidateQueries({ queryKey: ['question', messageId] }); },
  });
  const answered = current.status !== 'waiting';
  const status = current.status === 'waiting' ? '等待你的回复'
    : current.status === 'submitting' ? '回答已保存，正在交给助手'
    : current.status === 'answered' ? '已回答' : '此问题已结束';
  const error = answer.error instanceof TRPCClientError ? answer.error.message : '回答未能提交，请检查连接后重试。';

  return <section className="pa-question" aria-label="助手的问题" aria-busy={answer.isPending}>
    {current.sourceMod && <button type="button" className="message-mod-source" onClick={() => window.dispatchEvent(new CustomEvent('pa:open-mod',{detail:current.sourceMod}))}>此问题来自 {current.sourceMod.name}，回答将回到原任务</button>}
    <AskUserQuestionBlock
      data={current}
      toolCallId={current.toolCallId}
      answered={answered}
      answerData={current.answer ?? undefined}
      sessionStatus={answer.isError ? 'failed' : current.status === 'waiting' ? 'waiting_for_input' : 'completed'}
      onAnswer={answered ? undefined : (_text, _toolCallId, value) => { if (!answer.isPending) answer.mutate(value); }}
    />
    <output className="pa-question-status">{answer.isPending ? '正在保存你的回答…' : status}</output>
    {!answered && answer.error && <p className="pa-question-error" role="alert">{error}</p>}
    {state.isError && <p className="pa-question-error" role="alert">问题状态暂未更新。<button type="button" disabled={state.isFetching} onClick={() => { void state.refetch(); }}>重新加载</button></p>}
  </section>;
}
