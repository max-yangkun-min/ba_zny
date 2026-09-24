import { type BladeHubScenarioResource, scenariosApi } from "@/agent"
import type { useSkillIdFilter } from "@/agent/hooks/use-skills"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { X } from "lucide-react"
import { useMemo, useState } from "react"
import { filterBladeHubScenarios } from "./scenario-normalize"

/** BladeHub 场景导入弹窗的状态：打开时才加载列表，加载成功后在常用语弹窗存续期间复用。 */
export function useBladeHubScenarioImport() {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState("")
  const [resources, setResources] = useState<BladeHubScenarioResource[]>([])

  async function openDialog() {
    setOpen(true)
    setError(null)
    setSearch("")
    if (resources.length > 0) {
      return
    }
    try {
      setLoading(true)
      const items = await scenariosApi.listBladeHubScenarioResources(500)
      setResources(items)
    } catch (error) {
      setError((error as Error).message || "加载 BladeHub 场景失败")
    } finally {
      setLoading(false)
    }
  }

  const filteredResources = useMemo(() => filterBladeHubScenarios(resources, search), [resources, search])

  return { open, setOpen, openDialog, loading, error, search, setSearch, filteredResources }
}

export function BladeHubImportDialog({
  state,
  filterSkillIds,
  onImport,
}: {
  state: ReturnType<typeof useBladeHubScenarioImport>
  filterSkillIds: ReturnType<typeof useSkillIdFilter>
  onImport: (item: BladeHubScenarioResource) => void
}) {
  const { open, setOpen, loading, error, search, setSearch, filteredResources } = state
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-2xl p-4" showCloseButton={false}>
        <div className="mb-3 flex items-center justify-between gap-2">
          <DialogTitle className="text-sm font-semibold text-foreground">从 BladeHub 导入场景</DialogTitle>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="rounded-md p-1 text-muted-foreground hover:bg-accent"
            aria-label="关闭导入弹窗"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <input
          className="mb-3 w-full rounded-md border border-border bg-muted px-3 py-2 text-sm text-foreground outline-none focus:ring-1 focus:ring-ring"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="前端过滤：输入名称、描述或 skill 关键词"
        />

        <div className="max-h-[360px] overflow-auto rounded-md border border-border bg-[hsl(var(--muted))/0.45]">
          {loading ? (
            <p className="px-3 py-3 text-sm text-muted-foreground">加载 BladeHub 场景中...</p>
          ) : error ? (
            <p className="px-3 py-3 text-sm text-[hsl(var(--swf-danger))]">{error}</p>
          ) : filteredResources.length === 0 ? (
            <p className="px-3 py-3 text-sm text-muted-foreground">暂无可导入场景</p>
          ) : (
            filteredResources.map((item) => (
              <div
                key={`${item.resource_id}-${item.name}`}
                className="flex items-start justify-between gap-3 border-b border-border px-3 py-2 last:border-b-0"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">{item.name}</p>
                  {item.description ? (
                    <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                      {item.description}
                    </p>
                  ) : null}
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    skills: {filterSkillIds(item.skills).join(", ") || "无"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onImport(item)}
                  className="shrink-0 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
                >
                  导入
                </button>
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
