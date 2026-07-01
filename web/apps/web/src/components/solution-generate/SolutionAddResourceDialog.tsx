import { ChevronDown, ChevronRight, Plus, X } from "lucide-react"
import { useState } from "react"
import type { ResourceCategoryConfig, ResourceItem } from "./solution-utils"
import { getResourceConfigPreview, resolveDialogBadgeClass, RESOURCE_TYPE_LABELS } from "./solution-utils"

type AddResourceConfirmDialogProps = {
  item: ResourceItem
  category: ResourceCategoryConfig
  onClose: () => void
  onConfirm: () => void
  adding: boolean
}

export function SolutionAddResourceDialog({
  item,
  category,
  onClose,
  onConfirm,
  adding,
}: AddResourceConfirmDialogProps) {
  const [configExpanded, setConfigExpanded] = useState(true)
  const resolvedConfig = getResourceConfigPreview(item)
  const hasConfig = Object.keys(resolvedConfig).length > 0
  const typeLabel = RESOURCE_TYPE_LABELS[category.apiType] || "技能"
  const headerBadgeClass = resolveDialogBadgeClass(category.colorClass)
  const tags = Array.isArray(item.tags) ? item.tags.filter(Boolean) : []

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onClick={onClose}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose()
      }}
    >
      <div
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[hsl(var(--border))] px-5 py-4">
          <div className="flex min-w-0 items-start gap-3">
            <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-white ${headerBadgeClass}`}>
              {category.icon}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3 className="truncate text-base font-semibold text-[hsl(var(--foreground))]">
                  {item.name}
                </h3>
                <span className="rounded-full bg-[hsl(var(--secondary))] px-2 py-0.5 text-[10px] text-[hsl(var(--secondary-foreground))]">
                  {typeLabel}
                </span>
              </div>
              <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
                {item.description || "确认后会把该资源写入当前 SKILL 的 resource 配置中。"}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            <X size={16} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div className="grid gap-4">
            <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-4">
              <h4 className="mb-3 text-xs font-semibold uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))]">
                基本信息
              </h4>
              <dl className="grid gap-2 text-sm">
                <div className="grid grid-cols-[88px_1fr] gap-3">
                  <dt className="text-[hsl(var(--muted-foreground))]">ID</dt>
                  <dd className="break-all text-[hsl(var(--foreground))]">{item.id}</dd>
                </div>
                <div className="grid grid-cols-[88px_1fr] gap-3">
                  <dt className="text-[hsl(var(--muted-foreground))]">类型</dt>
                  <dd className="text-[hsl(var(--foreground))]">
                    {typeof item.subtype === "string" ? item.subtype : typeLabel}
                  </dd>
                </div>
              </dl>
            </section>

            <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-4">
              <button
                type="button"
                onClick={() => setConfigExpanded(!configExpanded)}
                className="flex items-center gap-1 text-xs font-semibold uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
              >
                {configExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                配置
              </button>
              {configExpanded ? (
                <pre className="mt-3 overflow-x-auto whitespace-pre-wrap break-all rounded-lg bg-[hsl(var(--muted))] p-3 text-xs leading-5 text-[hsl(var(--foreground))]">
                  {hasConfig ? JSON.stringify(resolvedConfig, null, 2) : "无配置"}
                </pre>
              ) : null}
            </section>

            {tags.length > 0 ? (
              <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-4">
                <h4 className="mb-3 text-xs font-semibold uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))]">
                  标签
                </h4>
                <div className="flex flex-wrap gap-1.5">
                  {tags.map((tag) => (
                    <span
                      key={tag}
                      className="rounded-full bg-[hsl(var(--secondary))] px-2 py-0.5 text-[10px] text-[hsl(var(--secondary-foreground))]"
                    >
                      {tag}
                    </span>
                  ))}
                </div>
              </section>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={adding}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-sm text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={adding}
            className="flex items-center gap-1.5 rounded-md bg-blue-500 px-3 py-1.5 text-sm text-white transition-colors hover:bg-blue-600 disabled:opacity-50"
          >
            <Plus size={14} />
            {adding ? "添加中..." : "添加到 SKILL"}
          </button>
        </div>
      </div>
    </div>
  )
}
