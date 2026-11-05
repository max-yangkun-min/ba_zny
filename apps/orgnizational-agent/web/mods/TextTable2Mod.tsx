import { modSurfaceStyle } from './themes';
import type { WorkbenchModProps } from './types';

const pendingLabel = (pending: WorkbenchModProps['items'][number]['pending']) => pending.kind === 'self' ? '轮到你' : pending.kind === 'external' ? `等 ${pending.actor}` : '助手在办';

/** 文字表格 2 号：账簿式全页排版。 */
export function TextTable2Mod({ items, theme, fontScale, memberNames, onOpen, page }: WorkbenchModProps) {
  return (
    <div className="mod-ledger" style={modSurfaceStyle(theme, fontScale)}>
      <header className="ledger-hd">
        <div><span className="ledger-kicker">LEDGER / {items.length} ENTRIES</span><h1>{page?.workbenchName ?? '工作台'}</h1><p>{page?.position ?? ''} · v{page?.version ?? 1}</p></div>
        <div className="ledger-stats"><span>助手 <b>{page?.counts.agent ?? 0}</b></span><span>待你 <b>{page?.counts.self ?? 0}</b></span><span>等对方 <b>{page?.counts.external ?? 0}</b></span></div>
      </header>
      <div className="ledger-table">
        <div className="ledger-row head"><span>#</span><span>编号</span><span>事项</span><span>状态</span><span>负责人</span><span>优先级</span><span>截止</span></div>
        {items.map((item, index) => (
          <button className="ledger-row" key={item.id} onClick={() => onOpen(item.id)}>
            <span className="ledger-no">{String(index + 1).padStart(2, '0')}</span>
            <span className="ledger-key">{item.issueKey}</span>
            <span className="ledger-title"><b>{item.title}</b><small>{item.itemType}{item.labels.length ? ` · ${item.labels.map(label => `#${label}`).join(' ')}` : ''}</small></span>
            <span className={`mod-status ${item.pending.kind}`}>{pendingLabel(item.pending)}</span>
            <span>{item.assigneeId ? memberNames[item.assigneeId] ?? item.assigneeId : '未分配'}</span>
            <span>{item.priority ?? '—'}</span>
            <span>{item.dueAt ? new Date(item.dueAt).toLocaleDateString('zh-CN') : '—'}</span>
          </button>
        ))}
      </div>
      {!items.length ? <div className="ledger-empty">账簿里还没有事项。</div> : null}
    </div>
  );
}
