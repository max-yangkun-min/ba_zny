import { ToggleGroup, ToggleGroupItem } from "@blade-hq/ui/components/toggle-group"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { useQueryClient } from "@tanstack/react-query"
import { BookOpen, ChevronDown, ChevronUp, Database, Send, Trash2, Wrench, X } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import { apiFetch } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { type SkillInfoResourceItem, useSkillInfo } from "./skill-info-query"

type ResourceGroupKey = "datasource" | "knowledge" | "tools" | "agent"

const resourceGroupStyles: Record<
  ResourceGroupKey,
  {
    iconBgClass: string
    iconTextClass: string
    iconAccentClass: string
    /** 选中分组的样式；hover / data-[state=on] 两份是为了盖过 ToggleGroupItem 自带的 hover 与选中底色。 */
    tabActiveClass: string
  }
> = {
  datasource: {
    iconBgClass: "bg-blue-500",
    iconTextClass: "text-white",
    iconAccentClass: "text-blue-400",
    tabActiveClass: "border-blue-500 bg-blue-500/12 hover:bg-blue-500/12 data-[state=on]:bg-blue-500/12",
  },
  knowledge: {
    iconBgClass: "bg-green-500",
    iconTextClass: "text-white",
    iconAccentClass: "text-green-400",
    tabActiveClass: "border-green-500 bg-green-500/12 hover:bg-green-500/12 data-[state=on]:bg-green-500/12",
  },
  tools: {
    iconBgClass: "bg-orange-500",
    iconTextClass: "text-white",
    iconAccentClass: "text-orange-400",
    tabActiveClass: "border-orange-500 bg-orange-500/12 hover:bg-orange-500/12 data-[state=on]:bg-orange-500/12",
  },
  agent: {
    iconBgClass: "bg-violet-500",
    iconTextClass: "text-white",
    iconAccentClass: "text-violet-400",
    tabActiveClass: "border-violet-500 bg-violet-500/12 hover:bg-violet-500/12 data-[state=on]:bg-violet-500/12",
  },
}


export function SkillExistingResources({ sessionId }: { sessionId: string }) {
  const [activeGroup, setActiveGroup] = useState<ResourceGroupKey>("datasource")
  const [expanded, setExpanded] = useState(false)
  const [selectedResource, setSelectedResource] = useState<{
    groupKey: ResourceGroupKey
    label: string
    resource: SkillInfoResourceItem
  } | null>(null)
  const [resourceToDelete, setResourceToDelete] = useState<{
    groupKey: ResourceGroupKey
    label: string
    resource: SkillInfoResourceItem
  } | null>(null)
  const [deleting, setDeleting] = useState(false)
  const queryClient = useQueryClient()
  const { data: skillInfo, isLoading } = useSkillInfo(sessionId)

  const groups = useMemo(() => {
    const resources = skillInfo?.resources ?? {}
    return [
      {
        key: "datasource" as const,
        label: "数据源",
        icon: Database,
        items: Array.isArray(resources.datasource) ? resources.datasource : [],
      },
      {
        key: "knowledge" as const,
        label: "知识库",
        icon: BookOpen,
        items: Array.isArray(resources.knowledge) ? resources.knowledge : [],
      },
      {
        key: "tools" as const,
        label: "工具",
        icon: Wrench,
        items: Array.isArray(resources.tools) ? resources.tools : [],
      },
      {
        key: "agent" as const,
        label: "输出目标",
        icon: Send,
        items: Array.isArray(resources.agent) ? resources.agent : [],
      },
    ]
  }, [skillInfo])

  const totalCount = useMemo(
    () => groups.reduce((sum, group) => sum + group.items.length, 0),
    [groups],
  )

  useEffect(() => {
    setExpanded(totalCount > 0)
  }, [totalCount])

  useEffect(() => {
    const nextActive = groups[0]?.key ?? "datasource"
    if (!groups.some((group) => group.key === activeGroup)) {
      setActiveGroup(nextActive)
    }
  }, [activeGroup, groups])

  const currentGroup = groups.find((group) => group.key === activeGroup) ?? groups[0]
  const currentItems = currentGroup?.items ?? []

  if (!isLoading && totalCount === 0) {
    return null
  }

  const handleDeleteResource = async () => {
    if (!resourceToDelete) return

    setDeleting(true)
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/skill-delete-resource`, {
        method: "POST",
        body: JSON.stringify({
          type: resourceToDelete.groupKey,
          subtype: String(resourceToDelete.resource.subtype || ""),
          id: String(resourceToDelete.resource.id || ""),
          name: String(resourceToDelete.resource.name || ""),
        }),
      })

      await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.skillInfo(sessionId) })
      setResourceToDelete(null)
      setSelectedResource(null)
    } catch (error) {
      console.error("Failed to delete resource:", error)
      toast.error(error instanceof Error ? error.message : "删除资源失败")
    } finally {
      setDeleting(false)
    }
  }

  return (
    <section
      className={`shrink-0 border-t border-border bg-[hsl(var(--muted))/0.7] transition-[height] duration-200 ${
        expanded ? "h-64" : "h-12"
      }`}
    >
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex items-center justify-between gap-3 border-b border-border px-3 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-3 overflow-hidden">
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-[10px] font-medium uppercase tracking-[0.16em] text-muted-foreground">
                SKILL引用资源
              </span>
              <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] text-secondary-foreground">
                {totalCount}
              </span>
            </div>
            <ToggleGroup
              type="single"
              spacing={1}
              value={currentGroup.key}
              onValueChange={(value) => {
                // 单选分组：再点一次当前项不取消选中。
                if (value) setActiveGroup(value as ResourceGroupKey)
              }}
              aria-label="引用资源分组"
              className="flex w-auto min-w-0 flex-1 items-center gap-1 overflow-x-auto rounded-none"
            >
              {groups.map((group) => {
                const Icon = group.icon
                const isActive = group.key === currentGroup.key
                const activeClass = resourceGroupStyles[group.key].tabActiveClass

                return (
                  <ToggleGroupItem
                    key={group.key}
                    value={group.key}
                    className={`h-auto min-w-0 shrink-0 rounded-md border px-2.5 py-1 text-xs font-normal transition-colors ${
                      isActive
                        ? `${activeClass} text-foreground hover:text-foreground`
                        : "border-border text-muted-foreground hover:bg-accent hover:text-foreground"
                    }`}
                  >
                    <span className="flex items-center gap-1.5">
                      <Icon
                        size={12}
                        className={`size-3 ${
                          isActive
                            ? resourceGroupStyles[group.key].iconAccentClass
                            : "text-muted-foreground"
                        }`}
                      />
                      <span>{group.label}</span>
                      <span className="text-[10px] tabular-nums opacity-80">{group.items.length}</span>
                    </span>
                  </ToggleGroupItem>
                )
              })}
            </ToggleGroup>
          </div>
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <span>{expanded ? "收起" : "展开"}</span>
            {expanded ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
          </button>
        </div>

        {expanded ? (
          <>
            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
              {isLoading ? (
                <div className="rounded-xl border border-border bg-[hsl(var(--card))/0.75] px-4 py-8 text-center text-xs text-muted-foreground">
                  正在读取已引用资源...
                </div>
              ) : currentItems.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border bg-[hsl(var(--card))/0.5] px-4 py-8 text-center text-xs text-muted-foreground">
                  当前分组还没有引用资源
                </div>
              ) : (
                <div className="grid grid-cols-3 gap-2">
                  {currentItems.map((item, index) => (
                    <ResourceCard
                      key={`${currentGroup.key}-${item.id ?? item.name ?? index}`}
                      groupKey={currentGroup.key}
                      resource={item}
                      label={currentGroup.label}
                      icon={currentGroup.icon}
                      onDelete={() =>
                        setResourceToDelete({
                          groupKey: currentGroup.key,
                          label: currentGroup.label,
                          resource: item,
                        })}
                      onClick={() =>
                        setSelectedResource({
                          groupKey: currentGroup.key,
                          label: currentGroup.label,
                          resource: item,
                        })}
                    />
                  ))}
                </div>
              )}
            </div>
          </>
        ) : (
          <div className="flex min-h-0 flex-1 items-center gap-2 overflow-x-auto px-3 py-2">
            {isLoading ? (
              <span className="text-xs text-muted-foreground">正在读取已引用资源...</span>
            ) : currentItems.length === 0 ? (
              <span className="text-xs text-muted-foreground">暂无已引用资源</span>
            ) : (
              currentItems.map((item, index) => {
                const Icon = currentGroup.icon
                return (
                  <div
                    key={`${currentGroup.key}-collapsed-${item.id ?? item.name ?? index}`}
                    className="flex shrink-0 items-center gap-2 rounded-full border border-border bg-card px-3 py-1.5 text-xs text-foreground"
                  >
                    <Icon size={12} className="text-[hsl(var(--studio-primary))]" />
                    <span className="max-w-40 truncate">{item.name || String(item.id || "未命名资源")}</span>
                  </div>
                )
              })
            )}
          </div>
        )}
      </div>
      {selectedResource ? (
        <ResourceDetailModal
          groupKey={selectedResource.groupKey}
          label={selectedResource.label}
          resource={selectedResource.resource}
          onClose={() => setSelectedResource(null)}
        />
      ) : null}
      {resourceToDelete ? (
        <DeleteResourceConfirmModal
          deleting={deleting}
          groupKey={resourceToDelete.groupKey}
          label={resourceToDelete.label}
          resource={resourceToDelete.resource}
          onClose={() => setResourceToDelete(null)}
          onConfirm={handleDeleteResource}
        />
      ) : null}
    </section>
  )
}

function ResourceCard({
  groupKey,
  resource,
  label,
  icon: Icon,
  onDelete,
  onClick,
}: {
  groupKey: ResourceGroupKey
  resource: SkillInfoResourceItem
  label: string
  icon: typeof Database
  onDelete: () => void
  onClick: () => void
}) {
  const summaryRows = buildSummary(resource, label)
  const tags = normalizeTags(resource.tags)
  const styles = resourceGroupStyles[groupKey]

  return (
    <article className="group relative rounded-xl border border-border bg-card p-3 text-left shadow-[0_10px_24px_-24px_rgba(0,0,0,0.7)] transition-colors hover:border-[hsl(var(--studio-primary))] hover:bg-accent">
      <button
        type="button"
        onClick={onClick}
        className="block w-full text-left"
      >
      <div className="mb-3 flex items-start gap-2.5 pr-8">
        <div className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${styles.iconBgClass} ${styles.iconTextClass}`}>
          <Icon size={15} />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-xs font-semibold text-foreground">
            {resource.name || String(resource.id || "未命名资源")}
          </h3>
          <p className="mt-0.5 line-clamp-2 text-[11px] leading-4 text-muted-foreground">
            {resource.description || "SKILL.md 中已存在的外部资源配置"}
          </p>
        </div>
      </div>

      <dl className="space-y-1.5 border-t border-border pt-2.5">
        {summaryRows.length === 0 ? (
          <div className="text-[11px] text-muted-foreground">暂无关键配置字段</div>
        ) : (
          summaryRows.map((row) => (
            <div key={row.label} className="grid grid-cols-[54px_1fr] gap-2 text-[11px]">
              <dt className="text-muted-foreground">{row.label}</dt>
              <dd className="truncate text-foreground">{row.value}</dd>
            </div>
          ))
        )}
      </dl>

      {tags.length > 0 ? (
        <div className="mt-2.5 flex flex-wrap gap-1">
          {tags.slice(0, 2).map((tag) => (
            <span
              key={tag}
              className="rounded-full bg-secondary px-1.5 py-0.5 text-[10px] text-secondary-foreground"
            >
              {tag}
            </span>
          ))}
        </div>
      ) : null}
      </button>
      <button
        type="button"
        onClick={onDelete}
        className="absolute right-3 top-3 rounded-md p-1 text-muted-foreground opacity-0 [@media(hover:none)]:opacity-100 transition-opacity hover:bg-red-500/10 hover:text-red-400 group-hover:opacity-100"
        title="删除资源"
      >
        <Trash2 size={14} />
      </button>
    </article>
  )
}

function DeleteResourceConfirmModal({
  groupKey,
  label,
  resource,
  deleting,
  onClose,
  onConfirm,
}: {
  groupKey: ResourceGroupKey
  label: string
  resource: SkillInfoResourceItem
  deleting: boolean
  onClose: () => void
  onConfirm: () => void
}) {
  const Icon = getGroupIcon(groupKey)
  const styles = resourceGroupStyles[groupKey]

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent showCloseButton={false} className="w-full max-w-lg gap-0 rounded-2xl p-0">
        <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="flex min-w-0 items-start gap-3">
            <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${styles.iconBgClass} ${styles.iconTextClass}`}>
              <Icon size={18} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <DialogTitle className="truncate text-base font-semibold text-foreground">
                  删除资源
                </DialogTitle>
                <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] text-secondary-foreground">
                  {label}
                </span>
              </div>
              <p className="mt-1 text-sm text-muted-foreground">
                删除后会从当前 SKILL 的资源目录中移除该配置文件。
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X size={16} />
          </button>
        </div>

        <div className="px-5 py-4">
          <section className="rounded-xl border border-border bg-background p-4">
            <dl className="grid gap-2 text-sm">
              <div className="grid grid-cols-[88px_1fr] gap-3">
                <dt className="text-muted-foreground">名称</dt>
                <dd className="break-all text-foreground">
                  {resource.name || String(resource.id || "未命名资源")}
                </dd>
              </div>
              <div className="grid grid-cols-[88px_1fr] gap-3">
                <dt className="text-muted-foreground">ID</dt>
                <dd className="break-all text-foreground">{String(resource.id || "-")}</dd>
              </div>
              <div className="grid grid-cols-[88px_1fr] gap-3">
                <dt className="text-muted-foreground">类型</dt>
                <dd className="break-all text-foreground">{resource.subtype || label}</dd>
              </div>
            </dl>
          </section>
        </div>

        <div className="flex justify-end gap-2 border-t border-border px-5 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={deleting}
            className="rounded-md border border-border px-3 py-1.5 text-sm text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={deleting}
            className="flex items-center gap-1.5 rounded-md bg-red-500 px-3 py-1.5 text-sm text-white transition-colors hover:bg-red-600 disabled:opacity-50"
          >
            <Trash2 size={14} />
            {deleting ? "删除中..." : "确认删除"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function ResourceDetailModal({
  groupKey,
  label,
  resource,
  onClose,
}: {
  groupKey: ResourceGroupKey
  label: string
  resource: SkillInfoResourceItem
  onClose: () => void
}) {
  const Icon = getGroupIcon(groupKey)
  const styles = resourceGroupStyles[groupKey]
  const tags = normalizeTags(resource.tags)
  const detailRows = buildDetailRows(resource, label)
  const config = getResourceConfig(resource)

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent showCloseButton={false} className="max-h-[80vh] w-full max-w-2xl gap-0 overflow-hidden rounded-2xl p-0">
        <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="flex min-w-0 items-start gap-3">
            <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${styles.iconBgClass} ${styles.iconTextClass}`}>
              <Icon size={18} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <DialogTitle className="truncate text-base font-semibold text-foreground">
                  {resource.name || String(resource.id || "未命名资源")}
                </DialogTitle>
                <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] text-secondary-foreground">
                  {label}
                </span>
              </div>
              <p className="mt-1 text-sm text-muted-foreground">
                {resource.description || "SKILL.md 中已存在的外部资源配置"}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X size={16} />
          </button>
        </div>

        <div className="max-h-[calc(80vh-88px)] overflow-y-auto px-5 py-4">
          <div className="grid gap-4">
            <section className="rounded-xl border border-border bg-background p-4">
              <h4 className="mb-3 text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                基本信息
              </h4>
              <dl className="grid gap-2 text-sm">
                {detailRows.map((row) => (
                  <div key={row.label} className="grid grid-cols-[88px_1fr] gap-3">
                    <dt className="text-muted-foreground">{row.label}</dt>
                    <dd className="break-all text-foreground">{row.value}</dd>
                  </div>
                ))}
              </dl>
            </section>

            {tags.length > 0 ? (
              <section className="rounded-xl border border-border bg-background p-4">
                <h4 className="mb-3 text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                  标签
                </h4>
                <div className="flex flex-wrap gap-1.5">
                  {tags.map((tag) => (
                    <span
                      key={tag}
                      className="rounded-full bg-secondary px-2 py-0.5 text-[10px] text-secondary-foreground"
                    >
                      {tag}
                    </span>
                  ))}
                </div>
              </section>
            ) : null}

            <section className="rounded-xl border border-border bg-background p-4">
              <h4 className="mb-3 text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                配置
              </h4>
              <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs leading-5 text-foreground">
                {Object.keys(config).length > 0 ? JSON.stringify(config, null, 2) : "无配置"}
              </pre>
            </section>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function buildSummary(resource: SkillInfoResourceItem, fallbackLabel: string) {
  const rows: Array<{ label: string; value: string }> = []

  pushRow(rows, "类型", resource.subtype || fallbackLabel)
  pushRow(rows, "驱动", resource.driver)
  pushRow(rows, "服务", resource.provider_type)
  pushRow(rows, "知识库", resource.kg_name)
  pushRow(rows, "地址", resource.base_url)

  if (resource.config) {
    for (const [key, value] of Object.entries(resource.config)) {
      if (rows.length >= 3) break
      pushRow(rows, key, value)
    }
  }

  return rows.slice(0, 3)
}

function pushRow(rows: Array<{ label: string; value: string }>, label: string, value: unknown) {
  const text = formatValue(value)
  if (!text) return
  rows.push({ label, value: text })
}

function formatValue(value: unknown): string {
  if (value === undefined || value === null) return ""
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value)
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 2)
      .map((item) => formatValue(item))
      .filter(Boolean)
      .join(", ")
  }

  try {
    return JSON.stringify(value)
  } catch {
    return ""
  }
}

function normalizeTags(tags: SkillInfoResourceItem["tags"]) {
  if (Array.isArray(tags)) {
    return tags.filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0)
  }
  if (typeof tags === "string") {
    return tags.split(",").map((tag) => tag.trim()).filter(Boolean)
  }
  return []
}

function buildDetailRows(resource: SkillInfoResourceItem, fallbackLabel: string) {
  const rows: Array<{ label: string; value: string }> = []

  pushRow(rows, "ID", resource.id)
  pushRow(rows, "类型", resource.subtype || fallbackLabel)
  pushRow(rows, "驱动", resource.driver)
  pushRow(rows, "服务", resource.provider_type)
  pushRow(rows, "知识库", resource.kg_name)
  pushRow(rows, "地址", resource.base_url)
  pushRow(rows, "文件", resource._filename)

  return rows
}

function getGroupIcon(groupKey: ResourceGroupKey) {
  if (groupKey === "datasource") return Database
  if (groupKey === "knowledge") return BookOpen
  if (groupKey === "tools") return Wrench
  return Send
}

function getResourceConfig(resource: SkillInfoResourceItem): Record<string, unknown> {
  if (!resource.config || typeof resource.config !== "object" || Array.isArray(resource.config)) {
    return {}
  }
  return resource.config
}
