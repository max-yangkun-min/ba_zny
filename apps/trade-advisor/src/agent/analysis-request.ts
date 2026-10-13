import type { AgentSession } from '@blade-hq/agent-client';

/** Fetched data belongs to app_context; the user turn contains only the task. */
export async function sendAnalysisTask(
  session: Pick<AgentSession, 'attachApp' | 'send'>,
  requestText: string,
  intent: string,
): Promise<boolean> {
  const { task, ...snapshot } = JSON.parse(requestText);
  if (typeof task !== 'string' || !task.trim()) throw new Error('分析任务缺少要求');
  await session.attachApp({
    getContext: () => ({ 分析要求: task, 分析数据: snapshot }),
  });
  return session.send(intent);
}
