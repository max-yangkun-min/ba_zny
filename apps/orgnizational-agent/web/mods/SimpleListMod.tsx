import { ModPageHeader } from './PageHeader';
import type { WorkbenchModProps } from './types';

const pendingLabel = (pending: WorkbenchModProps['items'][number]['pending']) => pending.kind === 'self' ? '轮到你' : pending.kind === 'external' ? `等 ${pending.actor}` : '助手在办';

/** 无主题 Mod：固定黑白 Excel 样式，全宽显示。 */
export function SimpleListMod({ items, fontScale, memberNames, onOpen, page }: WorkbenchModProps) {
  const filler = Math.max(0, 18 - items.length);
  return (
    <div className={`mod-simple font-${fontScale}`}>
      <ModPageHeader page={page} variant="simple" />
      <div className="simple-sheet">
        <div className="simple-sheet-bar"><span>清单 / 全部事项</span><span>{items.length} 行</span></div>
        <div className="simple-table">
          <div className="simple-row head"><span className="simple-no" /><span>编号</span><span>事项</span><span>类型</span><span>状态</span><span>负责人</span><span>更新</span></div>
          {items.map((item, index) => (
            <button className="simple-row" key={item.id} onClick={() => onOpen(item.id)}>
              <span className="simple-no">{index + 1}</span>
              <span className="simple-key">{item.issueKey}</span>
              <span className="simple-title">{item.title}</span>
              <span>{item.itemType}</span>
              <span className={`simple-status ${item.pending.kind}`}>{pendingLabel(item.pending)}</span>
              <span>{item.assigneeId ? memberNames[item.assigneeId] ?? item.assigneeId : '未分配'}</span>
              <span className="simple-date">{new Date(item.updatedAt).toLocaleDateString('zh-CN')}</span>
            </button>
          ))}
          {Array.from({ length: filler }, (_, index) => (
            <div className="simple-row empty" key={`empty-${index}`}>
              <span className="simple-no">{items.length + index + 1}</span><span /><span /><span /><span /><span /><span />
            </div>
          ))}
        </div>
        {!items.length ? <div className="simple-empty"><b>清单里还没有事项</b><span>新建任务后会出现在第一行。</span></div> : null}
      </div>
    </div>
  );
}
