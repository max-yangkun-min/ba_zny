import { Handle, Position, type NodeProps, type Node } from "@xyflow/react"
import { GitMerge } from "lucide-react"

export type JoinNodeData = { label: string; config?: Record<string, unknown> }

export function JoinNode({ selected }: NodeProps<Node<JoinNodeData>>) {
  return (
    <div
      className={`flex h-8 w-8 items-center justify-center rounded border-2 bg-gray-50 shadow-sm ${
        selected ? "border-gray-500 ring-2 ring-gray-200" : "border-gray-300"
      }`}
      title="收束"
    >
      <Handle type="target" position={Position.Top} className="!h-2 !w-2 !border-gray-400 !bg-gray-400" />
      <GitMerge size={14} className="text-gray-500" />
      <Handle type="source" position={Position.Bottom} className="!h-2 !w-2 !border-gray-400 !bg-gray-400" />
    </div>
  )
}
