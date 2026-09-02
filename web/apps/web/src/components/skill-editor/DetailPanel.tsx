import { GripVertical, X } from "lucide-react"
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { ResourceBase } from "@/agent"
import { setPanelResizeDragging } from "@/components/layout/ResizeHandle"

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
  defaultHeight?: number
  minHeight?: number
  maxHeight?: number
}

export function DetailPanel({
  resource,
  onClose = () => undefined,
  defaultHeight = 320,
  minHeight = 180,
  maxHeight = 680,
}: DetailPanelProps) {
  const [height, setHeight] = useState<number>(defaultHeight)
  const dragging = useRef(false)
  const startY = useRef(0)
  const startHeight = useRef(0)

  useEffect(() => {
    if (!resource) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose()
      }
    }

    document.addEventListener("keydown", handleKeyDown)
    return () => {
      document.removeEventListener("keydown", handleKeyDown)
    }
  }, [resource, onClose])

  const clampHeight = useCallback(
    (nextHeight: number) => {
      const initial = Number.isFinite(nextHeight) ? nextHeight : defaultHeight
      return Math.max(minHeight, Math.min(maxHeight, initial))
    },
    [defaultHeight, maxHeight, minHeight],
  )

  const handlePointerMove = useCallback(
    (event: PointerEvent) => {
      if (!dragging.current) return

      const delta = event.clientY - startY.current
      setHeight(clampHeight(startHeight.current - delta))
    },
    [clampHeight],
  )

  const stopDragging = useCallback(() => {
    if (!dragging.current) return

    dragging.current = false
    window.removeEventListener("pointermove", handlePointerMove)
    window.removeEventListener("pointerup", stopDragging)
    window.removeEventListener("pointercancel", stopDragging)
    setPanelResizeDragging(false)
  }, [handlePointerMove])

  // 拖拽中途卸载也要走 stopDragging：除了解绑监听器，还得释放全站拖拽遮罩计数。
  useEffect(() => stopDragging, [stopDragging])

  const startDragging = useCallback(
    (event: { clientY: number }) => {
      dragging.current = true
      startY.current = event.clientY
      startHeight.current = height
      window.addEventListener("pointermove", handlePointerMove)
      window.addEventListener("pointerup", stopDragging)
      // 触屏/触控笔被系统手势打断时只发 pointercancel，收不到 pointerup；
      // 不接的话遮罩计数会一直挂着，整个页面点不动。
      window.addEventListener("pointercancel", stopDragging)
      // 手写把手不经过 ResizeHandle.tsx，要自己成对调用，接入全站拖拽遮罩（app.css）。
      setPanelResizeDragging(true)
    },
    [height, handlePointerMove, stopDragging],
  )

  const detailRows = useMemo(
    () => (resource ? buildDetailRows(resource) : []),
    [resource],
  )

  if (!resource) {
    return null
  }

  return (
    <div
      className="absolute inset-x-0 bottom-0 z-30 rounded-t-xl border-t border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-[0_-12px_30px_-20px_rgba(0,0,0,0.4)]"
      style={{ height: `${height}px` }}
    >
      <button
        type="button"
        onPointerDown={startDragging}
        aria-label="拖拽调整详情面板高度"
        className="flex h-6 w-full cursor-ns-resize items-center justify-center border-b border-[hsl(var(--border))] bg-[hsl(var(--secondary))] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
      >
        <GripVertical size={14} className="-rotate-90" />
      </button>

      <div className="flex h-full min-h-0 flex-col">
        <div className="border-b border-[hsl(var(--border))] px-4 py-3">
          <div className="mb-2 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-xs uppercase tracking-[0.18em] text-[hsl(var(--muted-foreground))]">
                资源详情
              </div>
              <div className="truncate text-lg font-semibold text-[hsl(var(--foreground))]">
                {resource.name}
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="关闭详情面板"
              className="rounded-md p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            >
              <X size={16} />
            </button>
          </div>

          <p className="text-sm leading-relaxed text-[hsl(var(--muted-foreground))]">
            {resource.description}
          </p>

          <div className="mt-2 flex flex-wrap gap-1.5">
            {resource.tags.length === 0 ? (
              <span className="inline-flex rounded-full bg-[hsl(var(--secondary))/60] px-2 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
                无标签
              </span>
            ) : (
              resource.tags.map((tag) => (
                <span
                  key={tag}
                  className="inline-flex rounded-full bg-[hsl(var(--secondary))] px-2 py-0.5 text-[10px] text-[hsl(var(--secondary-foreground))]"
                >
                  {tag}
                </span>
              ))
            )}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          <div className="space-y-4">
            <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-3">
              <h4 className="mb-2 text-xs font-semibold uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))]">
                {getTypeLabel(resource.type)}
              </h4>
              <dl className="grid gap-2 text-sm">
                {detailRows.map((entry) => (
                  <div key={`${entry.label}-${entry.value}`} className="grid grid-cols-[130px_1fr] gap-2 text-sm">
                    <dt className="text-[hsl(var(--muted-foreground))]">{entry.label}</dt>
                    <dd className="text-[hsl(var(--foreground))]">{entry.value}</dd>
                  </div>
                ))}
              </dl>
            </section>

            {resource.type === "tools" ? renderToolsSection(resource) : null}
          </div>
        </div>
      </div>
    </div>
  )
}

function getTypeLabel(type?: string) {
  if (type === "tools") return "工具详情"
  if (type === "data") return "数据源详情"
  if (type === "knowledge") return "知识库详情"
  if (type === "agent") return "智能体详情"
  return "资源详情"
}

function buildDetailRows(resource: DetailPanelResource) {
  const rows: Array<{ label: string; value: ReactNode }> = []
  const healthStatus = String(resource.health_status || resource.healthStatus || "")

  if (resource.type === "tools") {
    rows.push(
      { label: "provider_type", value: resource.provider_type || "-" },
      { label: "normalized_url", value: resource.normalized_url || "-" },
      { label: "health_status", value: healthStatus || "-" },
      {
        label: "配置摘要",
        value: renderConfigSummary(resource.config),
      },
    )
    return rows
  }

  if (resource.type === "data") {
    rows.push(
      { label: "subtype", value: resource.subtype || "-" },
      { label: "driver", value: resource.driver || "-" },
      {
        label: "连接配置摘要",
        value: renderConfigSummary(resource.config),
      },
    )
    return rows
  }

  if (resource.type === "knowledge") {
    rows.push(
      { label: "subtype", value: resource.subtype || "-" },
      { label: "base_url", value: resource.base_url || "-" },
      { label: "kg_name", value: resource.kg_name || "-" },
    )
    return rows
  }

  if (resource.type === "agent") {
    rows.push(
      { label: "subtype", value: resource.subtype || "-" },
      {
        label: "连接配置",
        value: renderConfigSummary(resource.config),
      },
    )
    return rows
  }

  rows.push({ label: "类型", value: resource.type || "未知" })
  rows.push({
    label: "连接配置摘要",
    value: renderConfigSummary(resource.config),
  })
  return rows
}

function renderToolsSection(resource: DetailPanelResource) {
  const tools = getDiscoveredTools(resource)
  if (tools.length === 0) {
    return (
      <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-3">
        <h4 className="mb-2 text-xs font-semibold uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))]">
          已发现工具列表
        </h4>
        <div className="text-xs text-[hsl(var(--muted-foreground))]">暂无已发现工具</div>
      </section>
    )
  }

  return (
    <section className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-3">
      <h4 className="mb-2 text-xs font-semibold uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))]">
        已发现工具列表
      </h4>
      <ul className="space-y-1.5">
        {tools.map((tool, index) => (
          <li
            key={`${formatValue(tool)}-${index}`}
            className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1.5 text-sm text-[hsl(var(--foreground))]"
          >
            {formatValue(tool)}
          </li>
        ))}
      </ul>
    </section>
  )
}

function getDiscoveredTools(resource: DetailPanelResource) {
  const candidates = [
    resource.discovered_tools,
    resource.discoveredTools,
    resource.tools,
  ]

  for (const tools of candidates) {
    if (Array.isArray(tools) && tools.every((tool) => tool !== undefined)) {
      return tools
    }
  }

  return []
}

function renderConfigSummary(config: Record<string, unknown> | undefined): ReactNode {
  if (!config || Object.keys(config).length === 0) {
    return <span className="text-[hsl(var(--muted-foreground))]">无可用连接配置</span>
  }

  const entries = Object.entries(config)
  const visible = entries.slice(0, 6)

  return (
    <ul className="space-y-1">
      {visible.map(([key, value]) => (
        <li key={key} className="text-xs text-[hsl(var(--foreground))]">
          {key}: {formatValue(value)}
        </li>
      ))}
      {entries.length > 6 ? (
        <li className="text-xs text-[hsl(var(--muted-foreground))]">还有更多配置项...</li>
      ) : null}
    </ul>
  )
}

function formatValue(value: unknown): ReactNode {
  if (value === null || value === undefined) return "-"
  if (["string", "number", "boolean"].includes(typeof value)) return String(value)

  if (Array.isArray(value)) {
    if (value.length === 0) return "[]"
    return value.map((item) => formatValue(item)).join(", ")
  }

  if (typeof value === "object") {
    try {
      return JSON.stringify(value)
    } catch {
      return "[object]"
    }
  }

  return String(value)
}
