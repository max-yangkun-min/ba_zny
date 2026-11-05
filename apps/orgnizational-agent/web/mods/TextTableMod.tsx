import { modSurfaceStyle } from './themes';
import { ModPageHeader } from './PageHeader';
import type { WorkbenchModProps } from './types';

const pendingLabel = (pending: WorkbenchModProps['items'][number]['pending']) => pending.kind === 'self' ? '轮到你' : pending.kind === 'external' ? `等 ${pending.actor}` : '助手在办';
const priorityLabel: Record<string, string> = { low: 'LOW', normal: 'NORMAL', high: 'HIGH', urgent: 'URGENT' };

export function TextTableMod({ items, theme, fontScale, memberNames, onOpen, page }: WorkbenchModProps) {
  return (
    <div className="mod-surface mod-text-table" style={modSurfaceStyle(theme, fontScale)}>
      <ModPageHeader page={page} variant="text" />
      <div className="text-table-hd"><span>TEXT / TABLE</span><span>{String(items.length).padStart(2, '0')} RECORDS</span></div>
      <div className="text-table">
        <div className="text-table-row head"><span>KEY</span><span>TITLE</span><span>TYPE</span><span>STATUS</span><span>OWNER</span><span>PRI</span><span>DUE</span></div>
        {items.map(item => (
          <button className="text-table-row" key={item.id} onClick={() => onOpen(item.id)}>
            <span className="text-key">{item.issueKey}</span>
            <span className="text-title">{item.title}</span>
            <span>{item.itemType}</span>
            <span className={`text-status ${item.pending.kind}`}>{pendingLabel(item.pending)}</span>
            <span>{item.assigneeId ? memberNames[item.assigneeId] ?? item.assigneeId : '—'}</span>
            <span>{item.priority ? priorityLabel[item.priority] ?? item.priority : '—'}</span>
            <span>{item.dueAt ? new Date(item.dueAt).toISOString().slice(0, 10) : '—'}</span>
          </button>
        ))}
      </div>
      {!items.length ? <div className="text-empty">NO RECORDS</div> : null}
    </div>
  );
}
