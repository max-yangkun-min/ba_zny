import type { NodeTypes } from "@xyflow/react"
import { StartNode } from "./StartNode"
import { EndNode } from "./EndNode"
import { TaskNode } from "./TaskNode"
import { ParallelNode } from "./ParallelNode"
import { JoinNode } from "./JoinNode"
import { IfNode } from "./IfNode"
import { WhileNode } from "./WhileNode"

export const NODE_TYPE_LABELS: Record<string, string> = {
  start: "开始",
  end: "结束",
  task: "任务",
  parallel: "并行",
  join: "收束",
  if: "条件",
  while: "循环",
}

/** 在组件外部定义，避免每次渲染重新创建 */
export const nodeTypes: NodeTypes = {
  start: StartNode,
  end: EndNode,
  task: TaskNode,
  parallel: ParallelNode,
  join: JoinNode,
  if: IfNode,
  while: WhileNode,
}

export const ALL_NODE_TYPES = ["start", "end", "task", "parallel", "join", "if", "while"] as const
export type DagNodeType = (typeof ALL_NODE_TYPES)[number]
