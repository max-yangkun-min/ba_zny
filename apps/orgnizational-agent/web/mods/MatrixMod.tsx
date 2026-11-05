import { Fragment } from 'react';
import { ModPageHeader } from './PageHeader';
import { modSurfaceStyle } from './themes';
import type { RuntimeItemView, WorkbenchModProps } from './types';

const pendingLabel = (pending: RuntimeItemView['pending']) => pending.kind === 'self' ? '轮到你' : pending.kind === 'external' ? `等 ${pending.actor}` : '助手在办';
const initials = (name: string) => name.trim().slice(0, 1).toUpperCase() || '?';

/** 协同矩阵：行是负责人，列是流程阶段，格子里是任务。 */
export function MatrixMod({ items, stages, theme, fontScale, memberNames, onOpen, page }: WorkbenchModProps) {
  const ownerIds = [...new Set(items.map(item => item.assigneeId).filter((id): id is string => Boolean(id)))];
  const rows = [
    ...ownerIds.sort((a, b) => (memberNames[a] ?? a).localeCompare(memberNames[b] ?? b, 'zh-CN')).map(id => ({ id, name: memberNames[id] ?? id })),
    ...(items.some(item => !item.assigneeId) ? [{ id: '__none', name: '未分配' }] : []),
  ];
  return (
    <div className="mod-matrix" style={modSurfaceStyle(theme, fontScale)}>
      <ModPageHeader page={page} variant="matrix" />
      <div className="matrix-summary"><span>协同矩阵</span><em>{rows.length} 个责任方 · {stages.length} 个阶段</em></div>
      <div className="matrix-scroll">
        <div className="matrix-grid" style={{ gridTemplateColumns: `190px repeat(${Math.max(1, stages.length)}, minmax(150px, 1fr))` }}>
          <div className="matrix-corner">负责人 / 阶段</div>
          {stages.map(stage => <div className="matrix-stage" key={stage.id}><b>{stage.name}</b><span>{items.filter(item => item.stageId === stage.id).length}</span></div>)}
          {rows.map(row => (
            <Fragment key={row.id}>
              <div className="matrix-owner"><i>{initials(row.name)}</i><span>{row.name}</span></div>
              {stages.map(stage => {
                const cellItems = items.filter(item => item.stageId === stage.id && (row.id === '__none' ? !item.assigneeId : item.assigneeId === row.id));
                return (
                  <div className="matrix-cell" key={stage.id}>
                    {cellItems.map(item => (
                      <button className={`matrix-task ${item.pending.kind}`} key={item.id} onClick={() => onOpen(item.id)}>
                        <span className="matrix-task-key">{item.issueKey}</span>
                        <b>{item.title}</b>
                        <small>{pendingLabel(item.pending)}</small>
                      </button>
                    ))}
                    {!cellItems.length ? <span className="matrix-empty">—</span> : null}
                  </div>
                );
              })}
            </Fragment>
          ))}
        </div>
      </div>
    </div>
  );
}
