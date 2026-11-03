import { useEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronRight, CircleDot, Eye, FileText, MoreHorizontal, Pencil, Plus, Sparkles, X } from 'lucide-react';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '@blade-hq/ui/components/dropdown-menu';
import { api } from './api';
import { Markdown } from './Markdown';
import { Modal } from './Modal';
import type { Attachment, Task } from '../shared/types';
import type { Goal, GoalAction, GoalEvent } from '../server/goals';
import './goals.css';

const statuses = { active: '持续关注', paused: '已暂停', completed: '已完成', archived: '已归档' };
const stamp = (value: string) => new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
const day = (value: string) => new Date(value).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' });
const labels = { title: '目标', description: '说明', deadline: '期望完成', status: '状态' };
export default function Goals({ onArrange, onTask, onPreview }: { onArrange: (text: string, goalId?: string) => void; onTask: (task: Task) => void; onPreview: (file: Attachment) => void }) {
  const [filter, setFilter] = useState<'active' | 'completed' | 'all'>('active');
  const [selected, setSelected] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const goals = useQuery({ queryKey: ['goals', 'list'], queryFn: () => api.goals.list.query({ includeArchived: true }) });
  const client = useQueryClient();
  const completion = useMutation({ mutationFn: (input: { id: string; completed: boolean }) => api.goals.setCompleted.mutate(input),
    onSuccess: () => client.invalidateQueries({ queryKey: ['goals'] }) });
  const current = goals.data?.find(goal => goal.id === selected);
  const opener = useRef<HTMLButtonElement | null>(null);
  const close = () => { setSelected(null); opener.current?.focus(); };
  const items = goals.data?.filter(goal => filter === 'all' || goal.status === filter);
  return <main className={`goals-page ${current ? 'has-detail' : ''}`}>
    <section className="goals-overview" aria-label="目标列表">
      <div className="goals-heading"><h1>目标</h1><button className="goal-add" onClick={() => setShowCreate(true)}><Plus size={15} />添加目标</button></div>
      <nav className="goals-filters" aria-label="目标筛选">{([['active', '关注中'], ['completed', '已完成'], ['all', '全部']] as const).map(([key, label]) => <button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>{label}</button>)}</nav>
      {goals.isPending && <p className="goal-empty" role="status">正在加载…</p>}
      {goals.error && <div className="goal-empty" role="alert"><p>目标加载失败</p><button onClick={() => void goals.refetch()}>重试</button></div>}
      {completion.error && <p className="goal-empty error" role="alert">目标状态更新失败：{completion.error.message}</p>}
      {items?.length === 0 && <div className="goal-empty">{!goals.data?.length ? '还没有目标。' : '暂无这个状态的目标。'}</div>}
      <div className="goals-rows">{items?.map(goal => <div key={goal.id} className={`goal-row ${selected === goal.id ? 'selected' : ''}`} aria-busy={completion.isPending && completion.variables?.id === goal.id}>
        <input type="checkbox" className={`goal-marker ${goal.status}`} checked={goal.status === 'completed'} disabled={completion.isPending || goal.status === 'archived'} aria-label={`${goal.status === 'completed' ? '恢复关注' : '完成目标'}：${goal.title}`} title={goal.status === 'archived' ? '已归档的目标请先恢复后再操作' : goal.status === 'completed' ? '取消完成，恢复关注' : '标记为已完成'} onChange={event => completion.mutate({ id: goal.id, completed: event.currentTarget.checked })} />
        <button type="button" className="goal-open" aria-expanded={selected === goal.id} aria-controls="goal-detail" onClick={event => { opener.current = event.currentTarget; setSelected(goal.id); }}>
        <span className="goal-row-content"><strong>{goal.title}</strong><span className="goal-row-summary">{goal.continuation?.conclusion || goal.summary || goal.description}</span>{filter === 'all' && <small>{statuses[goal.status]}</small>}</span>
        </button>
      </div>)}</div>
    </section>
    {current && <GoalDetail key={current.id} goal={current} onClose={close} onArrange={text => onArrange(text, current.id)} onTask={onTask} onPreview={onPreview} />}
    {showCreate && <Modal title="创建目标" className="goal-create-dialog" onClose={() => setShowCreate(false)}>
      <p>首先，我们将在聊天中一起完善目标。你可以先说说想实现什么，助手会帮你梳理具体目标。目标确定后，你可以在这里查看后续进展。</p>
      <button type="button" className="goal-create-start" onClick={() => { setShowCreate(false); onArrange('我想设定一个目标：'); }}><Sparkles size={17} />开始吧</button>
    </Modal>}
  </main>;
}
function GoalDetail({ goal, onClose, onArrange, onTask, onPreview }: { goal: Goal; onClose: () => void; onArrange: (text: string, goalId?: string) => void; onTask: (task: Task) => void; onPreview: (file: Attachment) => void }) {
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => { close.current?.focus(); }, []);
  const history = useInfiniteQuery({ queryKey: ['goals', goal.id, 'timeline'], initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => api.goals.timeline.query({ id: goal.id, before: pageParam ?? undefined }), getNextPageParam: page => page.nextCursor ?? undefined });
  const artifacts = useQuery({ queryKey: ['goals', goal.id, 'artifacts'], queryFn: () => api.goals.artifacts.query({ id: goal.id }) });
  const cache = useQueryClient();
  const statusChange = useMutation({ mutationFn: (status: Goal['status']) => api.goals.setStatus.mutate({ id: goal.id, status }),
    onSuccess: () => cache.invalidateQueries({ queryKey: ['goals'] }) });
  const [showAction, setShowAction] = useState(false);
  const related = useQuery({ queryKey: ['goals', goal.id, 'action', goal.continuation?.actionId], queryFn: () => api.goals.action.query({ id: goal.continuation!.actionId! }), enabled: showAction && !!goal.continuation?.actionId });
  const entries = history.data?.pages.flatMap(page => page.items);
  const long = goal.description.length > 200 || goal.description.split('\n').length > 3;
  return <aside className="goal-detail" id="goal-detail" aria-labelledby="goal-title" onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); onClose(); } }}>
    <header className="goal-detail-header"><h2 id="goal-title">{goal.title}</h2><DropdownMenu><DropdownMenuTrigger asChild><button className="goal-icon-button" aria-label="目标操作"><MoreHorizontal size={18} /></button></DropdownMenuTrigger><DropdownMenuContent align="end" className="goal-menu">
      <DropdownMenuItem onSelect={() => onArrange(`我想调整“${goal.title}”这个目标：`)}>和助手调整</DropdownMenuItem>
      <DropdownMenuItem disabled={statusChange.isPending} onSelect={() => statusChange.mutate(goal.status === 'active' ? 'paused' : 'active')}>{goal.status === 'active' ? '暂停关注' : '恢复关注'}</DropdownMenuItem>
      {goal.status !== 'archived' && <DropdownMenuItem disabled={statusChange.isPending} onSelect={() => statusChange.mutate('archived')}>归档</DropdownMenuItem>}
    </DropdownMenuContent></DropdownMenu><button ref={close} className="goal-icon-button" aria-label="关闭目标详情" onClick={onClose}><X size={18} /></button></header>
    {statusChange.error && <p role="alert">{statusChange.error.message}</p>}
    <div className="goal-detail-scroll"><div className="goal-meta"><span className={`goal-status ${goal.status}`}>{statuses[goal.status]}</span>{goal.deadline && <span>{goal.deadline} 前</span>}</div>
      {goal.description && (long ? <details className="goal-brief"><summary><span>目标说明</span><ChevronRight size={13} /></summary><div className="markdown"><Markdown>{goal.description}</Markdown></div></details> : <div className="goal-description markdown"><Markdown>{goal.description}</Markdown></div>)}
      {goal.summary && !goal.continuation && <section className="goal-description markdown"><h3>当前进展</h3><Markdown>{goal.summary}</Markdown></section>}
      {goal.continuation && <section className="goal-description markdown" aria-label="下一步与等待事项">
        <h3>当前结论</h3><Markdown>{goal.continuation.conclusion}</Markdown>
        <h3>下一步</h3><Markdown>{goal.continuation.nextStep}</Markdown>
        {goal.continuation.waitingFor && <><h3>正在等待</h3><Markdown>{goal.continuation.waitingFor}</Markdown></>}
        {goal.continuation.actionId && <button type="button" className="goal-task-link" onClick={() => setShowAction(value => !value)} aria-expanded={showAction}>查看相关行动与结果</button>}
        {showAction && related.isPending && <output>正在加载相关行动…</output>}
        {showAction && related.error && <p role="alert">行动加载失败 <button type="button" onClick={() => void related.refetch()}>重试</button></p>}
        {showAction && related.data && <ActionResult action={related.data} onTask={onTask} />}
      </section>}
      {artifacts.error && <p role="alert" className="goal-empty">成果加载失败 <button onClick={() => void artifacts.refetch()}>重试</button></p>}
      {!!artifacts.data?.length && <section className="goal-resources" aria-label="关联成果"><h3>关联成果 · {artifacts.data.length}</h3>{artifacts.data.map(file => <button key={file.id} className="goal-resource" onClick={() => onPreview(file)}><span className="goal-file-icon"><FileText size={18} /></span><span><strong>{file.name}</strong><small>文档</small></span><ChevronRight size={14} /></button>)}</section>}
      <h3 className="goal-timeline-title">动态</h3>
      {history.isPending && <p className="goal-empty" role="status">正在加载…</p>}
      {history.error && <p role="alert" className="goal-empty">动态加载失败 <button onClick={() => void history.refetch()}>重试</button></p>}
      {entries?.length === 0 && <p className="goal-empty">暂无动态。</p>}
      <div className="goal-events">{entries?.map((entry, index) => <div key={entry.sequence}>{(index === 0 || day(entries[index - 1].at) !== day(entry.at)) && <h4 className="goal-day">{day(entry.at)}</h4>}<article className="goal-event">
        <span className={`goal-event-icon ${entry.kind}`} aria-hidden="true">{entry.kind === 'change' ? <Pencil size={12} /> : entry.kind === 'observation' ? <Eye size={11} /> : entry.kind === 'action' ? <CircleDot size={11} /> : <Check size={11} />}</span><div><div className="goal-event-heading"><time>{stamp(entry.at)}</time>{entry.kind === 'observation' && <span className="goal-ai">观察</span>}{entry.kind === 'action' && <span className="goal-ai">行动</span>}{entry.kind === 'change' && entry.origin === 'ai' && <span className="goal-ai"><Sparkles size={10} />AI 主动调整</span>}</div>
          {entry.title && <strong className="goal-observation-title">{entry.title}</strong>}
          <div className="goal-event-summary markdown"><Markdown>{entry.summary}</Markdown></div>
          {!!entry.sources.length && <details className="goal-sources"><summary>查看来源 · {entry.sources.length}</summary>{entry.sources.map((source, index) => <p key={index}>{source.url ? <a href={source.url} target="_blank" rel="noreferrer">{source.title}</a> : source.title}<small>{source.publishedAt && <>发布时间：{stamp(source.publishedAt)} · </>}核查时间：{stamp(source.checkedAt)}</small></p>)}</details>}
          {entry.action && <ActionResult action={entry.action} onTask={onTask} />}
          {entry.kind === 'change' && <GoalChanges entry={entry} />}
          <div className="goal-event-links">{entry.tasks.map(task => <button key={task.id} onClick={() => onTask(task)}>查看工作：{task.title}</button>)}{entry.files.map(file => <button key={file.id} onClick={() => onPreview(file)}>查看文件：{file.name}</button>)}</div>
          {entry.messages.map(message => <blockquote key={message.sequence}>{message.preview}</blockquote>)}
        </div></article></div>)}</div>
      {history.hasNextPage && <button className="goal-more" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>{history.isFetchingNextPage ? '正在加载…' : '更早记录'}</button>}
    </div>
  </aside>;
}
const taskStatuses = { queued: '等待执行', running: '执行中', waiting: '待补充', stopping: '正在停止', stopped: '已停止', succeeded: '执行已完成', failed: '执行未完成' };
function ActionResult({ action, onTask }: { action: GoalAction; onTask: (task: Task) => void }) {
  const label = action.status === 'active' ? action.attempts.some(attempt => !attempt.finishedAt) ? '处理中' : '执行已结束，待确认结果'
    : { pending: '待处理', waiting: '待补充', completed: '已完成', failed: '未完成', dismissed: '未采纳' }[action.status];
  return <div className="goal-action-result">
    <p className="goal-action-status">{label} · {stamp(action.updated_at)}</p>
    {action.observation && <details className="goal-sources"><summary>关联观察：{action.observation.title}</summary><div className="goal-event-summary markdown"><Markdown>{action.observation.summary}</Markdown></div></details>}
    {action.summary && <div className="goal-event-summary markdown"><Markdown>{action.summary}</Markdown></div>}
    {action.attempts.map((attempt, index) => <details className="goal-attempt" key={`${attempt.task.id}:${attempt.generation}`} open={index === action.attempts.length - 1}>
      <summary>{attempt.task.title} · {taskStatuses[attempt.task.status]}</summary>
      {attempt.finishedAt && <small>{stamp(attempt.finishedAt)}</small>}
      {attempt.result && <div className="goal-event-summary markdown"><Markdown>{attempt.result}</Markdown></div>}
      {attempt.task.error && <p>{attempt.task.error}</p>}
      <button type="button" className="goal-task-link" onClick={() => onTask(attempt.task)}>查看工作详情</button>
    </details>)}
    {action.conclusions.length > 1 && <details className="goal-sources"><summary>处理记录</summary>{action.conclusions.map((conclusion, index) => <div key={index}><small>{stamp(conclusion.at)}</small><div className="goal-event-summary markdown"><Markdown>{conclusion.summary}</Markdown></div></div>)}</details>}
  </div>;
}
function GoalChanges({ entry }: { entry: GoalEvent }) {
  const value = (key: keyof typeof labels, text: string | null | undefined) => text == null ? '未设置' : key === 'status' ? statuses[text as keyof typeof statuses] : text || '空';
  return <details className="goal-changes"><summary>查看变更</summary>{(Object.keys(labels) as (keyof typeof labels)[]).filter(key => entry.before?.[key] !== entry.after?.[key]).map(key =>
    <p key={key}>{labels[key]}：{entry.before ? `${value(key, entry.before[key])} → ` : ''}{value(key, entry.after?.[key])}</p>)}</details>;
}
