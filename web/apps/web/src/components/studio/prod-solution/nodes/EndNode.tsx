import { Handle, Position, type NodeProps, type Node } from "@xyflow/react"
import { Flag } from "lucide-react"

export type EndNodeData = { label: string; config?: Record<string, unknown> }

export function EndNode({ data, selected }: NodeProps<Node<EndNodeData>>) {
  return (
    <div
      className={`min-w-[100px] rounded-lg border-2 bg-red-50 px-3 py-2 text-center text-xs shadow-sm ${
        selected ? "border-red-500 ring-2 ring-red-200" : "border-red-300"
      }`}
    >
      <Handle type="target" position={Position.Top} className="!h-2 !w-2 !border-red-400 !bg-red-400" />
      <div className="flex items-center justify-center gap-1.5">
        <Flag size={12} className="shrink-0 text-red-500" />
        <span className="truncate font-medium text-red-700">{data.label || "结束"}</span>
      </div>
    </div>
  )
}
