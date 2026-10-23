import { useEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Check, ChevronRight, FileText, MoreHorizontal, Pencil, Plus, Sparkles, X } from 'lucide-react';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '@blade-hq/ui/components/dropdown-menu';
import { api } from './api';
import { Markdown } from './Markdown';
import type { Attachment, Task } from '../shared/types';
import type { Goal, GoalEvent } from '../server/goals';
import './goals.css';

const statuses = { active: '持续关注', paused: '已暂停', completed: '已完成', archived: '已归档' };
const stamp = (value: string) => new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
const day = (value: string) => new Date(value).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' });
const labels = { title: '目标', description: '说明', deadline: '期望完成', status: '状态' };
export default function Goals({ onArrange, onTask, onPreview }: { onArrange: (text: string) => void; onTask: (task: Task) => void; onPreview: (file: Attachment) => void }) {
  const [filter, setFilter] = useState<'active' | 'completed' | 'all'>('active');
  const [selected, setSelected] = useState<string | null>(null);
  const goals = useQuery({ queryKey: ['goals', 'list'], queryFn: () => api.goals.list.query({ includeArchived: true }) });
  const current = goals.data?.find(goal => goal.id === selected);
  const opener = useRef<HTMLButtonElement | null>(null);
  const close = () => { setSelected(null); opener.current?.focus(); };
  const items = goals.data?.filter(goal => filter === 'all' || goal.status === filter);
  return <main className={`goals-page ${current ? 'has-detail' : ''}`}>
    <section className="goals-overview" aria-label="目标列表">
      <div className="goals-heading"><h1>目标</h1><button className="goal-add" onClick={() => onArrange('我想设定一个目标：')}><Plus size={15} />添加目标</button></div>
      <nav className="goals-filters" aria-label="目标筛选">{([['active', '关注中'], ['completed', '已完成'], ['all', '全部']] as const).map(([key, label]) => <button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>{label}</button>)}</nav>
      {goals.isPending && <p className="goal-empty" role="status">正在加载…</p>}
      {goals.error && <div className="goal-empty" role="alert"><p>目标加载失败</p><button onClick={() => void goals.refetch()}>重试</button></div>}
      {items?.length === 0 && <div className="goal-empty">{!goals.data?.length ? '还没有目标。' : '暂无这个状态的目标。'}</div>}
      <div className="goals-rows">{items?.map(goal => <button key={goal.id} className={`goal-row ${selected === goal.id ? 'selected' : ''}`} aria-expanded={selected === goal.id} aria-controls="goal-detail" onClick={event => { opener.current = event.currentTarget; setSelected(goal.id); }}>
        <span className={`goal-marker ${goal.status}`} aria-hidden="true">{goal.status === 'completed' && <Check size={12} />}</span>
        <span className="goal-row-content"><strong>{goal.title}</strong><span className="goal-row-summary">{goal.summary || goal.description}</span>{filter === 'all' && <small>{statuses[goal.status]}</small>}</span>
      </button>)}</div>
    </section>
    {current && <GoalDetail key={current.id} goal={current} onClose={close} onArrange={onArrange} onTask={onTask} onPreview={onPreview} />}
  </main>;
}
function GoalDetail({ goal, onClose, onArrange, onTask, onPreview }: { goal: Goal; onClose: () => void; onArrange: (text: string) => void; onTask: (task: Task) => void; onPreview: (file: Attachment) => void }) {
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => { close.current?.focus(); }, []);
  const history = useInfiniteQuery({ queryKey: ['goals', goal.id, 'timeline'], initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => api.goals.timeline.query({ id: goal.id, before: pageParam ?? undefined }), getNextPageParam: page => page.nextCursor ?? undefined });
  const artifacts = useQuery({ queryKey: ['goals', goal.id, 'artifacts'], queryFn: () => api.goals.artifacts.query({ id: goal.id }) });
  const entries = history.data?.pages.flatMap(page => page.items);
  const long = goal.description.length > 200 || goal.description.split('\n').length > 3;
  return <aside className="goal-detail" id="goal-detail" aria-labelledby="goal-title" onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); onClose(); } }}>
    <header className="goal-detail-header"><h2 id="goal-title">{goal.title}</h2><DropdownMenu><DropdownMenuTrigger asChild><button className="goal-icon-button" aria-label="目标操作"><MoreHorizontal size={18} /></button></DropdownMenuTrigger><DropdownMenuContent align="end" className="goal-menu">
      <DropdownMenuItem onSelect={() => onArrange(`我想调整“${goal.title}”这个目标：`)}>和助手调整</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => onArrange(`请${goal.status === 'active' ? '暂停' : '恢复'}“${goal.title}”这个目标。`)}>{goal.status === 'active' ? '暂停关注' : '恢复关注'}</DropdownMenuItem>
      {goal.status !== 'archived' && <DropdownMenuItem onSelect={() => onArrange(`请归档“${goal.title}”这个目标。`)}>归档</DropdownMenuItem>}
    </DropdownMenuContent></DropdownMenu><button ref={close} className="goal-icon-button" aria-label="关闭目标详情" onClick={onClose}><X size={18} /></button></header>
    <div className="goal-detail-scroll"><div className="goal-meta"><span className={`goal-status ${goal.status}`}>{statuses[goal.status]}</span>{goal.deadline && <span>{goal.deadline} 前</span>}</div>
      {goal.description && (long ? <details className="goal-brief"><summary><span>目标说明</span><ChevronRight size={13} /></summary><div className="markdown"><Markdown>{goal.description}</Markdown></div></details> : <div className="goal-description markdown"><Markdown>{goal.description}</Markdown></div>)}
      {artifacts.error && <p role="alert" className="goal-empty">成果加载失败 <button onClick={() => void artifacts.refetch()}>重试</button></p>}
      {!!artifacts.data?.length && <section className="goal-resources" aria-label="关联成果"><h3>关联成果 · {artifacts.data.length}</h3>{artifacts.data.map(file => <button key={file.id} className="goal-resource" onClick={() => onPreview(file)}><span className="goal-file-icon"><FileText size={18} /></span><span><strong>{file.name}</strong><small>文档</small></span><ChevronRight size={14} /></button>)}</section>}
      <h3 className="goal-timeline-title">动态</h3>
      {history.isPending && <p className="goal-empty" role="status">正在加载…</p>}
      {history.error && <p role="alert" className="goal-empty">动态加载失败 <button onClick={() => void history.refetch()}>重试</button></p>}
      {entries?.length === 0 && <p className="goal-empty">暂无动态。</p>}
      <div className="goal-events">{entries?.map((entry, index) => <div key={entry.sequence}>{(index === 0 || day(entries[index - 1].at) !== day(entry.at)) && <h4 className="goal-day">{day(entry.at)}</h4>}<article className="goal-event">
        <span className={`goal-event-icon ${entry.kind}`} aria-hidden="true">{entry.kind === 'change' ? <Pencil size={12} /> : <Check size={11} />}</span><div><div className="goal-event-heading"><time>{stamp(entry.at)}</time>{entry.kind === 'change' && entry.origin === 'ai' && <span className="goal-ai"><Sparkles size={10} />AI 主动调整</span>}</div><div className="goal-event-summary markdown"><Markdown>{entry.summary}</Markdown></div>
          {entry.kind === 'change' && <GoalChanges entry={entry} />}
          <div className="goal-event-links">{entry.tasks.map(task => <button key={task.id} onClick={() => onTask(task)}>查看工作：{task.title}</button>)}{entry.files.map(file => <button key={file.id} onClick={() => onPreview(file)}>查看文件：{file.name}</button>)}</div>
          {entry.messages.map(message => <blockquote key={message.sequence}>{message.preview}</blockquote>)}
        </div></article></div>)}</div>
      {history.hasNextPage && <button className="goal-more" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>{history.isFetchingNextPage ? '正在加载…' : '更早记录'}</button>}
    </div>
  </aside>;
}
function GoalChanges({ entry }: { entry: GoalEvent }) {
  const value = (key: keyof typeof labels, text: string | null | undefined) => text == null ? '未设置' : key === 'status' ? statuses[text as keyof typeof statuses] : text || '空';
  return <details className="goal-changes"><summary>查看变更</summary>{(Object.keys(labels) as (keyof typeof labels)[]).filter(key => entry.before?.[key] !== entry.after?.[key]).map(key =>
    <p key={key}>{labels[key]}：{entry.before ? `${value(key, entry.before[key])} → ` : ''}{value(key, entry.after?.[key])}</p>)}</details>;
}
