import { Handle, Position, type NodeProps, type Node } from "@xyflow/react"
import { Play } from "lucide-react"

export type StartNodeData = { label: string; config?: Record<string, unknown> }

export function StartNode({ data, selected }: NodeProps<Node<StartNodeData>>) {
  return (
    <div
      className={`min-w-[100px] rounded-lg border-2 bg-emerald-50 px-3 py-2 text-center text-xs shadow-sm ${
        selected ? "border-emerald-500 ring-2 ring-emerald-200" : "border-emerald-400"
      }`}
    >
      <div className="flex items-center justify-center gap-1.5">
        <Play size={12} className="ml-0.5 shrink-0 text-emerald-600" />
        <span className="truncate font-medium text-emerald-800">{data.label || "开始"}</span>
      </div>
      <Handle type="source" position={Position.Bottom} className="!h-2 !w-2 !border-emerald-400 !bg-emerald-400" />
    </div>
  )
}
