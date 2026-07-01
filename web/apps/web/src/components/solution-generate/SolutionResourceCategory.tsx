import { Check, ChevronDown, ChevronRight, Minus, Plus } from "lucide-react"
import type { ResourceCategoryConfig, ResourceItem } from "./solution-utils"
import { buildResourceAddedKey } from "./solution-utils"

type ResourceCategoryProps = {
  category: ResourceCategoryConfig
  expanded: boolean
  onToggle: () => void
  addedResourceIds: Set<string>
  onAddClick: (item: ResourceItem) => void
  onRemoveClick: (item: ResourceItem) => void
}

function resolveDotClass(value: string) {
  if (value.startsWith("text-")) {
    return `bg-${value.slice(5)}`
  }
  return "bg-slate-400"
}

export function SolutionResourceCategory({
  category,
  expanded,
  onToggle,
  addedResourceIds,
  onAddClick,
  onRemoveClick,
}: ResourceCategoryProps) {
  const { icon, label, colorClass, items } = category

  return (
    <div className="mb-1">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center gap-2 px-2 py-1.5 rounded hover:bg-[hsl(var(--accent))] text-left transition-colors"
      >
        {expanded ? (
          <ChevronDown size={14} className="text-[hsl(var(--muted-foreground))]" />
        ) : (
          <ChevronRight size={14} className="text-[hsl(var(--muted-foreground))]" />
        )}
        <span className={colorClass}>{icon}</span>
        <span className="text-sm text-[hsl(var(--foreground))]">{label}</span>
        <span className="ml-auto text-xs text-[hsl(var(--muted-foreground))]">{items.length}</span>
      </button>
      {expanded && (
        <div className="ml-6 space-y-0.5">
          {items.length === 0 ? (
            <div className="px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]">
              无匹配资源
            </div>
          ) : (
            items.map((item) => {
              const isAdded = addedResourceIds.has(buildResourceAddedKey(category.apiType, item.id))
              return (
                <div
                  key={item.id}
                  className={`group flex items-center gap-2 px-2 py-1 text-sm rounded transition-colors ${
                    isAdded
                      ? "text-emerald-400 bg-emerald-500/10"
                      : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
                  }`}
                >
                  {isAdded ? (
                    <Check size={12} className="text-emerald-400 shrink-0" />
                  ) : (
                    <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${resolveDotClass(colorClass)}`} />
                  )}
                  <span className="truncate flex-1">{item.name}</span>
                  {isAdded ? (
                    <button
                      type="button"
                      onClick={() => onRemoveClick(item)}
                      className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-red-500/20 transition-opacity"
                      title="从 SKILL 移除"
                    >
                      <Minus size={14} className="text-red-400" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onAddClick(item)}
                      className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-blue-500/20 transition-opacity"
                      title="添加到 SKILL"
                    >
                      <Plus size={14} className="text-blue-400" />
                    </button>
                  )}
                </div>
              )
            })
          )}
        </div>
      )}
    </div>
  )
}
