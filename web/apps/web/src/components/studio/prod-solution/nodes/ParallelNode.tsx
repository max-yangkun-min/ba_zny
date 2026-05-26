import { Handle, Position, type NodeProps, type Node } from "@xyflow/react"
import { GitBranch } from "lucide-react"

export type ParallelNodeData = { label: string; config?: Record<string, unknown> }

export function ParallelNode({ selected }: NodeProps<Node<ParallelNodeData>>) {
  return (
    <div
      className={`flex h-8 w-8 items-center justify-center rounded border-2 bg-green-50 shadow-sm ${
        selected ? "border-green-500 ring-2 ring-green-200" : "border-green-300"
      }`}
      title="分支"
    >
      <Handle type="target" position={Position.Top} className="!h-2 !w-2 !border-green-400 !bg-green-400" />
      <GitBranch size={14} className="text-green-600" />
      <Handle type="source" position={Position.Bottom} className="!h-2 !w-2 !border-green-400 !bg-green-400" />
    </div>
  )
}
