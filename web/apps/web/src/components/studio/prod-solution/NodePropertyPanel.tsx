import type { Node } from "@xyflow/react"
import { X } from "lucide-react"
import { NODE_TYPE_LABELS } from "./nodes"

interface NodePropertyPanelProps {
  node: Node | null
  editable?: boolean
  onUpdate: (id: string, data: Record<string, unknown>) => void
  onDelete?: (id: string) => void
  onClose: () => void
}

export function NodePropertyPanel({
  node,
  editable = false,
  onUpdate,
  onDelete,
  onClose,
}: NodePropertyPanelProps) {
  if (!node) return null

  const nodeType = node.type ?? "task"
  const data = node.data as Record<string, unknown>
  const config = (data.config ?? {}) as Record<string, unknown>
  const label = String(data.label ?? "")

  const updateField = (field: string, value: string) => {
    onUpdate(node.id, { ...data, [field]: value })
  }

  const updateConfig = (field: string, value: string) => {
    onUpdate(node.id, { ...data, config: { ...config, [field]: value } })
  }

  return (
    <div className="flex w-[280px] shrink-0 flex-col border-l border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-3 py-2">
        <span className="text-xs font-medium text-[hsl(var(--foreground))]">
          {NODE_TYPE_LABELS[nodeType] ?? nodeType} 属性
        </span>
        <button
          type="button"
          onClick={onClose}
          className="rounded p-0.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
        >
          <X size={14} />
        </button>
      </div>
      <div className="flex flex-col gap-3 overflow-auto p-3">
        <FieldGroup label="名称">
          <input
            type="text"
            value={label}
            onChange={(e) => updateField("label", e.target.value)}
            className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-[hsl(var(--primary))]"
          />
        </FieldGroup>

        {(nodeType === "if" || nodeType === "while") && (
          <FieldGroup label="条件">
            <input
              type="text"
              value={String(config.condition ?? "")}
              onChange={(e) => updateConfig("condition", e.target.value)}
              placeholder={nodeType === "if" ? "如: amount > 1000" : "如: retry < 3"}
              className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-[hsl(var(--primary))]"
            />
          </FieldGroup>
        )}
        {editable && onDelete ? (
          <button
            type="button"
            onClick={() => onDelete(node.id)}
            className="mt-2 rounded-md border border-red-200 bg-red-50 px-2 py-1.5 text-xs text-red-600 hover:bg-red-100"
          >
            删除当前节点
          </button>
        ) : null}
      </div>
    </div>
  )
}

function FieldGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[11px] font-medium text-[hsl(var(--muted-foreground))]">{label}</span>
      {children}
    </div>
  )
}
