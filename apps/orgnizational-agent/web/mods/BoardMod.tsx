import { modSurfaceStyle } from './themes';
import { ModPageHeader } from './PageHeader';
import type { WorkbenchModProps } from './types';

const pendingLabel = (pending: WorkbenchModProps['items'][number]['pending']) => {
  if (pending.kind === 'self') return '轮到你';
  if (pending.kind === 'external') return `等 ${pending.actor}`;
  return '助手在办';
};

export function BoardMod({ items, stages, theme, fontScale, onOpen, page }: WorkbenchModProps) {
  return (
    <div className="mod-surface mod-board" style={modSurfaceStyle(theme, fontScale)}>
      <ModPageHeader page={page} variant="board" />
      <div className="mod-board-sub"><b>流程看板</b><span>按阶段流转</span></div>
      <div className="mod-board-scroll">
      <div className={`cols rt-cols${stages.length > 4 ? ' is-fill' : ' is-capped'}`} style={{ gridTemplateColumns: stages.length > 4 ? `repeat(${Math.max(1, stages.length)}, minmax(0, 1fr))` : `repeat(${Math.max(1, stages.length)}, 240px)` }}>
        {stages.map(stage => {
          const list = items.filter(item => item.stageId === stage.id);
          return (
            <div className="col" key={stage.id}>
              <div className="chd"><span>{stage.name}</span><span className="num">{list.length}</span></div>
              {list.map(item => (
                <button className="card rt-card" key={item.id} onClick={() => onOpen(item.id)}>
                  <div className="t">{item.title}</div>
                  <div className="s">{item.issueKey} · {item.source}</div>
                  <div className="rt-card-ft">
                    <span className={`rt-pill ${item.pending.kind}`}>{pendingLabel(item.pending)}</span>
                    <span>{item.events.at(-1)?.text ?? '已进入流程'}</span>
                  </div>
                </button>
              ))}
              {!list.length ? <div className="rt-col-empty">暂无事项</div> : null}
            </div>
          );
        })}
      </div>
      </div>
    </div>
  );
}
