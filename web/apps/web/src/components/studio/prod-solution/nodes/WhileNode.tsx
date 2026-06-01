import { Handle, Position, type NodeProps, type Node } from "@xyflow/react"
import { RefreshCw } from "lucide-react"

export type WhileNodeData = { label: string; config?: { condition?: string } }

export function WhileNode({ data, selected }: NodeProps<Node<WhileNodeData>>) {
  const condition = data.config?.condition
  return (
    <div
      className={`min-w-[120px] rounded-lg border-2 bg-purple-50 px-3 py-2 text-center text-xs shadow-sm ${
        selected ? "border-purple-500 ring-2 ring-purple-200" : "border-purple-300"
      }`}
    >
      <Handle type="target" position={Position.Top} className="!h-2 !w-2 !border-purple-400 !bg-purple-400" />
      <div className="flex items-center justify-center gap-1.5">
        <RefreshCw size={12} className="shrink-0 text-purple-600" />
        <span className="truncate font-medium text-purple-800">{data.label || "循环"}</span>
      </div>
      {condition ? (
        <div className="mt-1 truncate text-[10px] text-purple-600">{condition}</div>
      ) : null}
      <Handle type="source" position={Position.Bottom} className="!h-2 !w-2 !border-purple-400 !bg-purple-400" />
    </div>
  )
}
