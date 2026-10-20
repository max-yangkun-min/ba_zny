import type { WorkflowStepProjection } from "../../schemas/projection"

/** 固定流程时间线的一条事件:step 开一张步骤卡,log 归并进上一张卡。
 * 形状与 session/workflow.ts 的 WorkflowRunEntry 一致(结构化兼容,直接互喂)。 */
export type WorkflowTimelineEntry =
  | { kind: "step"; stepId: string; desc: string; stepKind: string; status?: string }
  | { kind: "log"; text: string; stepId?: string }

const STEP_KINDS = new Set(["agent", "step", "parallel", "choice", "end"])

/** 解释执行落史的结构化步骤 → 时间线事件流:与 host live 事件逐行同文案、同顺序。
 * 命令步骤的「└ 输出」行从同一 4KiB 截断串推导(含 …(共N字) 记号),叶子步骤的
 * 「失败:」行还原 error 条目里存的失败说明(容器步骤的 error 条目不带说明)。
 * 条目按终态落盘(容器晚于子步骤、并行分支按完成先后),带 seq / log_seq 时按它们
 * 排回直播时的顺序;旧记录没有序号就按落盘顺序。流式与刷新重建必须渲染出相同结果。 */
export function workflowEntriesFromSteps(
  steps: readonly WorkflowStepProjection[],
): WorkflowTimelineEntry[] {
  const items: { key: number; entry: WorkflowTimelineEntry }[] = []
  const ordered = steps.every((step) => typeof step.seq === "number")
  steps.forEach((step, index) => {
    const base = ordered ? (step.seq as number) : index * 2
    const stepKind = step.step_kind && STEP_KINDS.has(step.step_kind) ? step.step_kind : "step"
    items.push({
      key: base,
      entry: { kind: "step", stepId: step.step_id, desc: step.desc ?? "", stepKind, status: step.status },
    })
    const logKey = ordered && typeof step.log_seq === "number" ? step.log_seq : base + 0.5
    const output = step.output ?? ""
    if (step.status === "done" && stepKind === "step") {
      // 按码点计数,与 Go shownOutput 的 rune 截断一致(emoji 不算两个字)
      const chars = Array.from(output)
      const shown = chars.length <= 300 ? output : `${chars.slice(0, 300).join("")}…(共${chars.length}字)`
      items.push({ key: logKey, entry: { kind: "log", text: `  └ 输出: ${shown || "(空)"}`, stepId: step.step_id } })
    }
    if (step.status === "error" && output) {
      items.push({ key: logKey, entry: { kind: "log", text: `失败: ${output}`, stepId: step.step_id } })
    }
  })
  return items.sort((a, b) => a.key - b.key).map((item) => item.entry)
}

/** 取消的运行在工具层留档是通用错误串(status=error),真相在步骤条目里:有步骤标记
 * cancelled 且没有步骤失败,整次运行按「已取消」呈现。并行分支失败时兄弟分支也会被
 * 取消,那是失败不是取消。 */
export function workflowRunCancelled(steps: readonly WorkflowStepProjection[]): boolean {
  return (
    steps.some((step) => step.status === "cancelled") &&
    !steps.some((step) => step.status === "error")
  )
}
