import { X } from "lucide-react"
import { type ReactNode, useMemo } from "react"
import { motion, AnimatePresence } from "motion/react"
import type { ResourceBase } from "@blade-hq/agent-kit/react"

type DetailPanelResource = ResourceBase & {
  type?: string
  subtype?: string
  provider_type?: string
  normalized_url?: string
  health_status?: string
  healthStatus?: string
  discovered_tools?: Array<unknown>
  discoveredTools?: Array<unknown>
  tools?: Array<unknown>
  driver?: string
  base_url?: string
  kg_name?: string
  config?: Record<string, unknown>
  [key: string]: unknown
}

type DetailPanelProps = {
  resource: DetailPanelResource | null
  onClose?: () => void
}

export function SolutionDetailPanel({ resource, onClose = () => undefined }: DetailPanelProps) {
  const detailRows = useMemo(() => (resource ? buildDetailRows(resource) : []), [resource])

  return (
    <AnimatePresence>
      {resource && (
        <motion.div
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={{ type: "spring", stiffness: 300, damping: 30, mass: 0.8 }}
          className="absolute inset-x-0 bottom-0 z-30 overflow-hidden rounded-t-xl border-t border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[0_-8px_30px_-12px_rgba(0,0,0,0.3)]"
        >
          <div className="flex flex-col">
            {/* Drag handle */}
            <div className="flex h-5 items-center justify-center border-b border-[hsl(var(--border))] bg-[hsl(var(--secondary))]">
              <div className="h-1 w-8 rounded-full bg-[hsl(var(--muted-foreground))/0.3]" />
            </div>

            {/* Header */}
            <div className="flex items-start justify-between gap-3 border-b border-[hsl(var(--border))] px-4 py-3">
              <div className="min-w-0">
                <div className="mb-0.5 text-[10px] uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))]">
                  {getTypeLabel(resource.type)}
                </div>
                <div className="truncate text-base font-semibold text-[hsl(var(--foreground))]">
                  {resource.name}
                </div>
                {resource.description && (
                  <p className="mt-0.5 text-xs leading-relaxed text-[hsl(var(--muted-foreground))]">
                    {resource.description}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={onClose}
                className="shrink-0 rounded-md p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
              >
                <X size={16} />
              </button>
            </div>

            {/* Content */}
            <div className="max-h-48 overflow-y-auto px-4 py-3">
              <div className="grid grid-cols-2 gap-3">
                {detailRows.length > 0 && (
                  <section className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-3">
                    <dl className="space-y-1.5 text-xs">
                      {detailRows.map((row) => (
                        <div key={`${row.label}-${row.value}`} className="flex items-start justify-between gap-2">
                          <dt className="shrink-0 text-[hsl(var(--muted-foreground))]">{row.label}</dt>
                          <dd className="truncate text-right text-[hsl(var(--foreground))]">{row.value}</dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                )}
                {resource.tags.length > 0 && (
                  <section className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-3">
                    <h4 className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-[hsl(var(--muted-foreground))]">标签</h4>
                    <div className="flex flex-wrap gap-1">
                      {resource.tags.map((tag) => (
                        <span key={tag} className="rounded-full bg-[hsl(var(--secondary))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--secondary-foreground))]">{tag}</span>
                      ))}
                    </div>
                  </section>
                )}
              </div>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

function getTypeLabel(type?: string) {
  if (type === "tools") return "工具详情"
  if (type === "data") return "数据源详情"
  if (type === "knowledge") return "知识库详情"
  if (type === "agent") return "智能体详情"
  return "技能详情"
}

function buildDetailRows(resource: DetailPanelResource) {
  const rows: Array<{ label: string; value: ReactNode }> = []
  const push = (label: string, value: unknown) => {
    if (value === undefined || value === null) return
    rows.push({ label, value: String(value) })
  }

  if (resource.type === "tools") {
    push("provider_type", resource.provider_type)
    push("normalized_url", resource.normalized_url)
    push("health_status", resource.health_status || resource.healthStatus)
    return rows
  }

  if (resource.type === "data") {
    push("subtype", resource.subtype)
    push("driver", resource.driver)
    return rows
  }

  if (resource.type === "knowledge") {
    push("subtype", resource.subtype)
    push("base_url", resource.base_url)
    push("kg_name", resource.kg_name)
    return rows
  }

  if (resource.type === "agent") {
    push("subtype", resource.subtype)
    return rows
  }

  push("类型", resource.type || "未知")
  return rows
}
