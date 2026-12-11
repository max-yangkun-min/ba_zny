import "./recent-session-batch.css"

interface RecentSessionBatchActionsProps {
  selecting: boolean
  busy: boolean
  selectedCount: number
  onToggle: () => void
  onSelectAll: () => void
  onClear: () => void
  onConfirm: () => void
}

/** 「最近对话」标题右侧的文字按钮。样式只挂在 data-recent-batch 上。 */
export function RecentSessionBatchActions({
  selecting,
  busy,
  selectedCount,
  onToggle,
  onSelectAll,
  onClear,
  onConfirm,
}: RecentSessionBatchActionsProps) {
  return (
    <span data-recent-batch="actions">
      <button
        type="button"
        data-recent-batch="toggle"
        aria-pressed={selecting}
        disabled={busy}
        onClick={onToggle}
      >
        {selecting ? "取消" : "批量删除"}
      </button>
      {selecting ? (
        <>
          <button type="button" data-recent-batch="all" disabled={busy} onClick={onSelectAll}>全选</button>
          <button type="button" data-recent-batch="none" disabled={busy} onClick={onClear}>取消全选</button>
          <button
            type="button"
            data-recent-batch="confirm"
            disabled={busy || selectedCount === 0}
            onClick={onConfirm}
          >
            删除所选
          </button>
        </>
      ) : null}
    </span>
  )
}
