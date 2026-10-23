import { useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api } from './api';
import type { Attachment, Task } from '../shared/types';
import type { GoalEvent } from '../server/goals';

const statuses = { active: '持续关注', paused: '已暂停', completed: '已完成', archived: '已归档' };
const stamp = (value: string) => new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
const labels = { title: '目标', description: '说明', deadline: '期望完成', status: '状态' };
export function Goals({ onArrange, onTask, onPreview }: { onArrange: (text: string) => void; onTask: (task: Task) => void; onPreview: (file: Attachment) => void }) {
  const [includeArchived, setIncludeArchived] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const goals = useQuery({ queryKey: ['goals', includeArchived], queryFn: () => api.goals.list.query({ includeArchived }) });
  return <div className="schedule-list">
    <p>告诉助手你想长期做到什么。助手也会根据交互调整目标，AI 主动调整会标明来源，实际进展留在时间线里。</p>
    <button className="secondary-button" onClick={() => onArrange('我想设定一个长期目标：')}>告诉助手我的目标</button>
    <label><input type="checkbox" checked={includeArchived} onChange={event => setIncludeArchived(event.target.checked)} /> 显示已归档目标</label>
    {goals.isPending && <p role="status">正在加载目标…</p>}
    {goals.error && <div role="alert"><p>目标加载失败，请重试。</p><button onClick={() => void goals.refetch()}>重新加载</button></div>}
    {goals.data?.length === 0 && <p>还没有目标。比如准备一场分享，或逐步提升英语口语。</p>}
    {goals.data?.map(goal => <article className="schedule-card" key={goal.id}>
      <div className="schedule-title"><strong>{goal.title}</strong><span>{statuses[goal.status]}{goal.deadline ? ` · 期望完成：${goal.deadline}` : ''}</span>
        {goal.last_modified_origin && <small>{goal.last_modified_origin === 'ai' ? 'AI 主动调整' : '按你的要求调整'} · {stamp(goal.updated_at)}</small>}
      </div>
      {goal.description && <p style={{ whiteSpace: 'pre-wrap' }}>{goal.description}</p>}
      <div className="schedule-actions"><button className="secondary-button" onClick={() => onArrange(goal.status === 'archived' ? `请恢复“${goal.title}”这个目标。` : `我想调整“${goal.title}”这个目标：`)}>{goal.status === 'archived' ? '告诉助手恢复' : '和助手调整'}</button>
        <button className="secondary-button" aria-expanded={selected === goal.id} onClick={() => setSelected(selected === goal.id ? null : goal.id)}>时间线</button></div>
      {selected === goal.id && <GoalTimeline id={goal.id} onTask={onTask} onPreview={onPreview} />}
    </article>)}
  </div>;
}
function GoalTimeline({ id, onTask, onPreview }: { id: string; onTask: (task: Task) => void; onPreview: (file: Attachment) => void }) {
  const history = useInfiniteQuery({ queryKey: ['goals', id, 'timeline'], initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => api.goals.timeline.query({ id, before: pageParam ?? undefined }), getNextPageParam: page => page.nextCursor ?? undefined });
  const entries = history.data?.pages.flatMap(page => page.items);
  return <div className="schedule-details">
    {history.isPending && <p role="status">正在加载时间线…</p>}
    {history.error && <div role="alert"><p>时间线加载失败。</p><button onClick={() => void history.refetch()}>重试</button></div>}
    {entries?.length === 0 && <p>还没有记录。有意义的进展会由助手记在这里。</p>}
    {entries?.map(entry => <article key={entry.sequence} className="goal-event">
      <p><small>{stamp(entry.at)} · {entry.origin === 'ai' ? 'AI 主动' : '你的要求'} · {entry.kind === 'change' ? '目标变更' : '进展记录'}</small></p>
      <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{entry.summary}</p>
      {entry.kind === 'change' && <GoalChanges entry={entry} />}
      {entry.tasks.map(task => <button className="secondary-button" key={task.id} onClick={() => onTask(task)}>查看工作：{task.title}</button>)}
      {entry.files.map(file => <button className="secondary-button" key={file.id} onClick={() => onPreview(file)}>查看文件：{file.name}</button>)}
      {entry.messages.map(message => <blockquote key={message.sequence}>{message.preview}</blockquote>)}
    </article>)}
    {history.hasNextPage && <button disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>{history.isFetchingNextPage ? '正在加载…' : '更早记录'}</button>}
  </div>;
}
function GoalChanges({ entry }: { entry: GoalEvent }) {
  const value = (key: keyof typeof labels, text: string | null | undefined) => text == null ? '未设置' : key === 'status' ? statuses[text as keyof typeof statuses] : text || '空';
  return <details><summary>查看变更</summary>{(Object.keys(labels) as (keyof typeof labels)[]).filter(key => entry.before?.[key] !== entry.after?.[key]).map(key =>
    <p key={key} style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{labels[key]}：{entry.before ? `${value(key, entry.before[key])} → ` : ''}{value(key, entry.after?.[key])}</p>)}</details>;
}
