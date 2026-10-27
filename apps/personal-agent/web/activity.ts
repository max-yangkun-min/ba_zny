import type { Conversation, Task, WorkSummary } from '../shared/types';

export function activityConversation(task: Pick<Task, 'id'> & { work?: Pick<WorkSummary, 'taskIds'> }, conversations: Conversation[]) {
  const taskIds = task.work?.taskIds ?? [task.id];
  return conversations.filter(c => c.taskId && taskIds.includes(c.taskId))
    .sort((a, b) => (b.lastToolSequence ?? 0) - (a.lastToolSequence ?? 0))[0];
}
