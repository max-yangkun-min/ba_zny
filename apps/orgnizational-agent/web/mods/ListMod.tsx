import { modSurfaceStyle } from './themes';
import { ModPageHeader } from './PageHeader';
import type { WorkbenchModProps } from './types';

const pendingLabel = (pending: WorkbenchModProps['items'][number]['pending']) => {
  if (pending.kind === 'self') return '轮到你';
  if (pending.kind === 'external') return `等 ${pending.actor}`;
  return '助手在办';
};

const priorityLabel: Record<string, string> = { low: '低', normal: '普通', high: '高', urgent: '紧急' };
const initials = (name: string) => name.trim().slice(0, 1).toUpperCase() || '?';

export function ListMod({ items, theme, fontScale, memberNames, onOpen, page }: WorkbenchModProps) {
  return (
    <div className="mod-surface mod-list" style={modSurfaceStyle(theme, fontScale)}>
      <ModPageHeader page={page} variant="list" />
      <div className="mod-list-top"><div><b>全部任务</b><span>{items.length} 项</span></div><span className="mod-list-hint">点击任意一行查看详情</span></div>
      <div className="mod-list-scroll">
        <div className="mod-list-row head">
          <span>编号</span><span>任务</span><span>状态</span><span>负责人</span><span>优先级</span><span>截止时间</span><span>更新</span>
        </div>
        {items.map(item => {
          const assignee = item.assigneeId ? memberNames[item.assigneeId] ?? item.assigneeId : '';
          return (
            <button className="mod-list-row" key={item.id} onClick={() => onOpen(item.id)}>
              <span className="mod-key">{item.issueKey}</span>
              <span className="mod-task">
                <span className="mod-task-icon">{item.itemType.slice(0, 1)}</span>
                <span className="mod-task-main"><b>{item.title}</b><small>{item.itemType}{item.labels.length ? ` · ${item.labels.map(label => `#${label}`).join(' ')}` : ''}</small></span>
              </span>
              <span><em className={`mod-status ${item.pending.kind}`}>{pendingLabel(item.pending)}</em></span>
              <span className="mod-assignee">{assignee ? <><i>{initials(assignee)}</i><span>{assignee}</span></> : <span className="mod-empty">未分配</span>}</span>
              <span>{item.priority ? <em className={`mod-priority ${item.priority}`}>{priorityLabel[item.priority] ?? item.priority}</em> : <span className="mod-empty">—</span>}</span>
              <span className={item.dueAt ? '' : 'mod-empty'}>{item.dueAt ? new Date(item.dueAt).toLocaleDateString('zh-CN') : '—'}</span>
              <span className="mod-date">{new Date(item.updatedAt).toLocaleDateString('zh-CN')}</span>
            </button>
          );
        })}
      </div>
      {!items.length ? <div className="mod-empty-state"><b>没有任务</b><span>当前筛选下还没有事项。</span></div> : null}
    </div>
  );
}
