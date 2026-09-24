import type { ArchitecturePayload, DagPayload } from "@/agent"

export const DAG_SPEC_CONTENT = `# DAG DSL 编写说明

## 数据格式

\`\`\`json
[
  { "id": "step1", "type": "task", "name": "步骤名称", "next": ["step2"] }
]
\`\`\`

## 节点类型

| type | 说明 | 特有字段 |
|------|------|---------|
| start | 开始节点（必须且仅 1 个） | next: 后续步骤 ID 列表 |
| end | 结束节点（至少 1 个） | 无出边 |
| task | 普通任务 | next: 后续步骤 ID 列表 |
| parallel | 并行分支 | branches: 并行执行的步骤 ID 列表 |
| join | 收束 | next: 后续步骤 ID 列表 |
| if | 条件分支 | condition, true: [...], false: [...] |
| while | 循环 | condition, body: [...], next: [...] |

## 示例

\`\`\`json
[
  { "id": "start", "type": "start", "name": "开始", "next": ["check"] },
  { "id": "check", "type": "if", "name": "审核", "condition": "amount > 1000", "true": ["review"], "false": ["approve"] },
  { "id": "review", "type": "task", "name": "人工复审", "next": ["approve"] },
  { "id": "approve", "type": "task", "name": "通过", "next": ["end"] },
  { "id": "end", "type": "end", "name": "结束" }
]
\`\`\`

请将生成的 DAG 数据写入当前工作空间的 dag.json（纯 JSON 数组，不含其他包装）。
`

export const ARCHITECTURE_SPEC_CONTENT = `# 架构编写说明

请用 JSON 对象描述组织架构，格式如下：

\`\`\`json
{
  "nodes": [
    { "id": "root", "name": "组织", "parent_id": null, "dashed_parent_ids": [] },
    { "id": "finance", "name": "财务部", "parent_id": "root", "dashed_parent_ids": [] }
  ]
}
\`\`\`

要求：
- parent_id 表示主汇报上级，每个节点最多只能有一个主上级。
- dashed_parent_ids 表示其他汇报上级，可以有多个，不参与主树约束。
- 请将生成结果写入当前工作空间的 architecture.json。
`

export type EditorMode = "visual" | "text"
export type EditorTab = "flow" | "architecture"

export function formatDateTime(value: string) {
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value))
}

export function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

export function parseDagText(value: string): DagPayload["steps"] {
  const parsed = JSON.parse(value)
  if (!Array.isArray(parsed)) {
    throw new Error("DSL JSON 必须是 steps 数组")
  }
  return parsed
}

export function parseArchitectureText(value: string): ArchitecturePayload {
  const parsed = JSON.parse(value)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("架构 JSON 必须是对象")
  }
  const nodes = (parsed as ArchitecturePayload).nodes
  if (!Array.isArray(nodes)) {
    throw new Error("架构 JSON 必须包含 nodes 数组")
  }
  return {
    nodes,
    viewport: (parsed as ArchitecturePayload).viewport ?? { x: 0, y: 0, zoom: 1 },
  }
}

export function readStoredAssistantOpen(key: string): boolean | null {
  try {
    const value = window.localStorage.getItem(key)
    if (value === "open") return true
    if (value === "closed") return false
  } catch {
    return null
  }
  return null
}

export function writeStoredAssistantOpen(key: string, open: boolean) {
  try {
    window.localStorage.setItem(key, open ? "open" : "closed")
  } catch {
    // Ignore storage errors.
  }
}

/** 发布前的本地结构校验：返回错误文案，通过时返回 null。 */
export function validateDagForPublish(steps: DagPayload["steps"]): string | null {
  const starts = steps.filter((s) => s.type === "start")
  const ends = steps.filter((s) => s.type === "end")
  if (starts.length !== 1) return `必须有且仅有 1 个开始节点，当前有 ${starts.length} 个`
  if (ends.length < 1) return "至少需要 1 个结束节点"
  // 检查从开始节点出发能否到达所有结束节点
  const stepMap = new Map(steps.map((s) => [s.id, s]))
  const reachable = new Set<string>()
  const queue = [starts[0].id]
  while (queue.length > 0) {
    const id = queue.shift()!
    if (reachable.has(id)) continue
    reachable.add(id)
    const step = stepMap.get(id)
    if (!step) continue
    for (const t of step.next ?? []) queue.push(t)
    for (const t of step.branches ?? []) queue.push(t)
    for (const t of step.true ?? []) queue.push(t)
    for (const t of step.false ?? []) queue.push(t)
    for (const t of step.body ?? []) queue.push(t)
  }
  const unreachableEnds = ends.filter((e) => !reachable.has(e.id))
  if (unreachableEnds.length > 0) return "存在从开始节点无法到达的结束节点"
  // 检查是否有非结束的叶子节点（没有出边且不是 end 类型）
  for (const step of steps) {
    if (step.type === "end" || step.type === "start") continue
    const hasOut = (step.next?.length ?? 0) + (step.branches?.length ?? 0) +
      (step.true?.length ?? 0) + (step.false?.length ?? 0) + (step.body?.length ?? 0)
    if (hasOut === 0 && reachable.has(step.id)) return `节点「${step.name}」没有连接到结束节点`
  }
  return null
}
