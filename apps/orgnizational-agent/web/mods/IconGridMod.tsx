import { modSurfaceStyle } from './themes';
import { ModPageHeader } from './PageHeader';
import type { WorkbenchModProps } from './types';

const pendingLabel = (pending: WorkbenchModProps['items'][number]['pending']) => pending.kind === 'self' ? '轮到你' : pending.kind === 'external' ? `等 ${pending.actor}` : '助手在办';

export function IconGridMod({ items, stages, theme, fontScale, memberNames, onOpen, page }: WorkbenchModProps) {
  return (
    <div className="mod-surface mod-icon-grid" style={modSurfaceStyle(theme, fontScale)}>
      <ModPageHeader page={page} variant="icons" />
      {stages.map(stage => {
        const list = items.filter(item => item.stageId === stage.id);
        return (
          <section className="icon-group" key={stage.id}>
            <div className="icon-group-hd"><span className="icon-dot" /><b>{stage.name}</b><span>{list.length}</span></div>
            <div className="icon-grid">
              {list.map(item => {
                const owner = item.assigneeId ? memberNames[item.assigneeId] ?? item.assigneeId : '';
                return (
                  <button className="icon-card" key={item.id} onClick={() => onOpen(item.id)}>
                    <span className="icon-badge">{item.itemType.slice(0, 1)}</span>
                    <span className="icon-card-title">{item.title}</span>
                    <span className="icon-card-key">{item.issueKey}</span>
                    <span className="icon-card-ft"><em className={`mod-status ${item.pending.kind}`}>{pendingLabel(item.pending)}</em>{owner ? <i>{owner.slice(0, 1)}</i> : null}</span>
                  </button>
                );
              })}
              {!list.length ? <div className="icon-empty">NO ITEMS</div> : null}
            </div>
          </section>
        );
      })}
    </div>
  );
}
