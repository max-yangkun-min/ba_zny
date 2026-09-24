import type { ArchitectureVersionListItem, DagVersionListItem } from "@/agent"
import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { GitBranch, Trash2 } from "lucide-react"
import { formatDateTime } from "./prod-solution-utils"

/** 编辑器右上角的历史版本面板：点版本进入预览，预览中可恢复到草稿或删除。 */
export function SolutionHistoryPanel({
  items,
  selectedVersion,
  onSelect,
  onRestore,
  onDelete,
  onClose,
}: {
  items: Array<DagVersionListItem | ArchitectureVersionListItem>
  selectedVersion: number | null
  onSelect: (version: number) => void
  onRestore: (version: number) => void
  onDelete: (version: number) => void
  onClose: () => void
}) {
  const { confirm, dialog: confirmDialog } = useConfirmDialog()

  return (
    <div className="absolute right-4 top-20 z-20 h-[calc(100%-6rem)] w-80 overflow-y-auto rounded-xl border border-border bg-card p-3 shadow-xl">
      <div className="mb-2 flex items-center justify-between">
        <div className="text-sm font-semibold">历史版本</div>
        <button
          className="text-xs text-muted-foreground"
          onClick={onClose}
          type="button"
        >
          关闭
        </button>
      </div>
      <div className="space-y-2">
        {items.map((item) => (
          <div className="rounded-lg border border-border bg-card p-2" key={item.version}>
            <button
              className="w-full text-left"
              onClick={() => onSelect(item.version)}
              type="button"
            >
              <div className="flex items-center justify-between text-sm font-medium">
                <span>v{item.version}</span>
                <div className="flex gap-1">
                  {item.is_published ? (
                    <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-400">已发布</span>
                  ) : null}
                </div>
              </div>
              <div className="mt-1 text-xs text-muted-foreground">{item.message || "无备注"}</div>
              <div className="mt-1 text-[11px] text-muted-foreground">{formatDateTime(item.created_at)}</div>
            </button>
            <div className="mt-2 flex gap-2">
              {selectedVersion === item.version ? (
                <button
                  className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[11px]"
                  onClick={async () => {
                    const confirmed = await confirm({
                      title: "恢复将覆盖当前未提交的编辑内容，确认恢复？",
                      confirmText: "恢复",
                    })
                    if (!confirmed) return
                    onRestore(item.version)
                  }}
                  type="button"
                >
                  <GitBranch className="h-3 w-3" />
                  恢复此版本
                </button>
              ) : null}
              <button
                className="inline-flex items-center gap-1 rounded border border-red-200 px-2 py-1 text-[11px] text-red-500 hover:bg-red-50"
                onClick={async () => {
                  const confirmed = await confirm({
                    title: `确认删除版本 v${item.version}？`,
                    confirmText: "删除",
                    destructive: true,
                  })
                  if (!confirmed) return
                  onDelete(item.version)
                }}
                type="button"
              >
                <Trash2 className="h-3 w-3" />
                删除
              </button>
            </div>
          </div>
        ))}
      </div>
      {confirmDialog}
    </div>
  )
}
