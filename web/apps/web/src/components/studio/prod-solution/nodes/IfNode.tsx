import { Handle, Position, type NodeProps, type Node } from "@xyflow/react"
import { GitFork } from "lucide-react"

export type IfNodeData = { label: string; config?: { condition?: string } }

export function IfNode({ data, selected }: NodeProps<Node<IfNodeData>>) {
  const condition = data.config?.condition
  return (
    <div
      className={`min-w-[100px] rounded-lg border-2 bg-amber-50 px-3 py-2 text-center text-xs shadow-sm ${
        selected ? "border-amber-500 ring-2 ring-amber-200" : "border-amber-300"
      }`}
      style={{ transform: "rotate(0deg)" }}
    >
      <Handle type="target" position={Position.Top} className="!h-2 !w-2 !border-amber-400 !bg-amber-400" />
      <div className="flex items-center justify-center gap-1.5">
        <GitFork size={12} className="shrink-0 text-amber-600" />
        <span className="truncate font-medium text-amber-800">{data.label || "条件"}</span>
      </div>
      {condition ? (
        <div className="mt-1 truncate text-[10px] text-amber-600">{condition}</div>
      ) : null}
      <Handle
        type="source"
        position={Position.Left}
        id="false"
        className="!h-2 !w-2 !border-red-400 !bg-red-400"
      />
      <Handle
        type="source"
        position={Position.Right}
        id="true"
        className="!h-2 !w-2 !border-green-400 !bg-green-400"
      />
    </div>
  )
}
