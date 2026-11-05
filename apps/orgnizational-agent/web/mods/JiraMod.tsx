import { ModPageHeader } from './PageHeader';
import { modSurfaceStyle } from './themes';
import type { WorkbenchModProps } from './types';

const pendingLabel = (pending: WorkbenchModProps['items'][number]['pending']) => {
  if (pending.kind === 'self') return '轮到你';
  if (pending.kind === 'external') return `等 ${pending.actor}`;
  return '助手在办';
};

const priorityLabel: Record<string, string> = { low: '低', normal: '普通', high: '高', urgent: '紧急' };
const initials = (name: string) => name.trim().slice(0, 1).toUpperCase() || '?';

export function JiraMod({ items, theme, fontScale, memberNames, onOpen, page }: WorkbenchModProps) {
  const groups = new Map<string, WorkbenchModProps['items']>();
  for (const item of items) {
    const list = groups.get(item.stageName) ?? [];
    list.push(item);
    groups.set(item.stageName, list);
  }
  return (
    <div className="mod-surface mod-jira" style={modSurfaceStyle(theme, fontScale)}>
      <ModPageHeader page={page} variant="jira" />
      <div className="jira-filter-bar">
        <div className="jira-filter-left"><b>全部事项</b><span>{items.length}</span></div>
        <div className="jira-legend"><span className="mod-status agent">助手在办</span><span className="mod-status self">待你确认</span><span className="mod-status external">等对方</span></div>
      </div>
      <div className="jira-table">
        <div className="jira-head"><span>事项</span><span>状态</span><span>负责人</span><span>优先级</span><span>截止</span><span>更新</span></div>
        {[...groups.entries()].map(([stageName, list]) => (
          <div className="jira-group" key={stageName}>
            <div className="jira-group-hd"><span className="jira-dot" /><b>{stageName}</b><span className="jira-count">{list.length}</span><span className="jira-rule" /></div>
            {list.map(item => {
              const assignee = item.assigneeId ? memberNames[item.assigneeId] ?? item.assigneeId : '';
              return (
                <button className="jira-row" key={item.id} onClick={() => onOpen(item.id)}>
                  <span className="jira-main">
                    <span className="jira-type">{item.itemType.slice(0, 1)}</span>
                    <span className="jira-copy"><span className="jira-key">{item.issueKey}</span><b>{item.title}</b>{item.labels.length ? <small>{item.labels.map(label => `#${label}`).join(' ')}</small> : null}</span>
                  </span>
                  <span><em className={`mod-status ${item.pending.kind}`}>{pendingLabel(item.pending)}</em></span>
                  <span className="mod-assignee">{assignee ? <><i>{initials(assignee)}</i><span>{assignee}</span></> : <span className="mod-empty">未分配</span>}</span>
                  <span>{item.priority ? <em className={`mod-priority ${item.priority}`}>{priorityLabel[item.priority] ?? item.priority}</em> : <span className="mod-empty">—</span>}</span>
                  <span className={item.dueAt ? 'jira-due' : 'mod-empty'}>{item.dueAt ? new Date(item.dueAt).toLocaleDateString('zh-CN') : '—'}</span>
                  <span className="mod-date">{new Date(item.updatedAt).toLocaleDateString('zh-CN')}</span>
                </button>
              );
            })}
          </div>
        ))}
      </div>
      {!items.length ? <div className="mod-empty-state"><b>没有事项</b><span>当前筛选下还没有事项。</span></div> : null}
    </div>
  );
}
