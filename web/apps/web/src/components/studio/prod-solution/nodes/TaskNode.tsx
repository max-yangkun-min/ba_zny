import { Handle, Position, type NodeProps, type Node } from "@xyflow/react"
import { ClipboardList } from "lucide-react"

export type TaskNodeData = { label: string; config?: Record<string, unknown> }

export function TaskNode({ data, selected }: NodeProps<Node<TaskNodeData>>) {
  return (
    <div
      className={`min-w-[120px] rounded-lg border-2 bg-blue-50 px-3 py-2 text-center text-xs shadow-sm ${
        selected ? "border-blue-500 ring-2 ring-blue-200" : "border-blue-300"
      }`}
    >
      <Handle type="target" position={Position.Top} className="!h-2 !w-2 !border-blue-400 !bg-blue-400" />
      <div className="flex items-center justify-center gap-1.5">
        <ClipboardList size={12} className="shrink-0 text-blue-500" />
        <span className="truncate font-medium text-blue-800">{data.label || "任务"}</span>
      </div>
      <Handle type="source" position={Position.Bottom} className="!h-2 !w-2 !border-blue-400 !bg-blue-400" />
    </div>
  )
}
