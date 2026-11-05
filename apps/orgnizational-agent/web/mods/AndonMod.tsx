import { ModPageHeader } from './PageHeader';
import { modSurfaceStyle } from './themes';
import type { RuntimeItemView, WorkbenchModProps } from './types';

const pendingLabel = (pending: RuntimeItemView['pending']) => pending.kind === 'self' ? '轮到你确认' : pending.kind === 'external' ? `等 ${pending.actor} 确认` : '助手在办';

/** 异常安灯墙：只显示需要人介入或已经异常的事项。 */
export function AndonMod({ items, theme, fontScale, memberNames, onOpen, page }: WorkbenchModProps) {
  const now = Date.now();
  const issues = items.filter(item => item.pending.kind !== 'agent' || item.priority === 'urgent' || (item.dueAt && new Date(item.dueAt).getTime() < now));
  const overdue = (item: RuntimeItemView) => Boolean(item.dueAt && new Date(item.dueAt).getTime() < now);
  return (
    <div className="mod-andon" style={modSurfaceStyle(theme, fontScale)}>
      <ModPageHeader page={page} variant="andon" />
      <div className="andon-head"><div><b>异常安灯墙</b><span>只显示需要人处理的事项；正常任务已隐藏</span></div><strong>{issues.length ? `${issues.length} 项待处理` : '全部正常'}</strong></div>
      {issues.length ? (
        <div className="andon-grid">
          {issues.map(item => {
            const owner = item.assigneeId ? memberNames[item.assigneeId] ?? item.assigneeId : '未分配';
            return (
              <button className={`andon-card ${item.pending.kind}${overdue(item) ? ' is-overdue' : ''}`} key={item.id} onClick={() => onOpen(item.id)}>
                <span className="andon-lamp" />
                <span className="andon-key">{item.issueKey}</span>
                <b>{item.title}</b>
                <span className="andon-meta">{item.stageName} · {owner}</span>
                <span className="andon-reason">{pendingLabel(item.pending)}{overdue(item) ? ' · 已逾期' : ''}</span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="andon-clear"><span className="andon-lamp" /><b>当前没有异常</b><p>所有任务都在正常流转。</p></div>
      )}
    </div>
  );
}
