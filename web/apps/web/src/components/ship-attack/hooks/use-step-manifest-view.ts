import type { PrimarySkillSnapshot, Task } from "@agent/core"
import { useMemo } from "react"
import { deriveRuntimeSteps } from "../runtime-steps"
import type { StepInfo } from "../types"
import type { StepFilesMap } from "./use-output-files"

/**
 * 把主 skill 快照（v2 PrimarySkillSnapshot）声明的"完整步骤骨架"和运行态
 * 推导的 StepInfo 合成一份完整列表。
 *
 * 设计意图（详见 design-v2.md §5.2）：
 * - 无快照或 stages 空：直接返回 runtime 推导结果（例如 session 未绑定主
 *   skill 的兜底；实际上此时 ship-attack 页面会在 ShipAttackShell 层已经
 *   因 unsupported 而不渲染三栏，这里仍兼容做个防御）
 * - 有快照：以 stages.steps[].n 为骨架，未运行 step 显示 pending + label；
 *   已运行 step 优先用 runtime 的 title，runtime title 为空时回退到 label
 */
export function useStepManifestView(
  snapshot: PrimarySkillSnapshot | undefined,
  tasks: Task[],
  outputFiles: StepFilesMap,
): StepInfo[] {
  return useMemo(() => {
    const runtimeSteps = deriveRuntimeSteps(tasks, outputFiles)

    const stages = snapshot?.stages
    if (!stages || stages.length === 0) {
      return runtimeSteps
    }

    const manifest = stages
      .flatMap((stage) => stage.steps)
      .sort((a, b) => a.n - b.n)
    if (manifest.length === 0) {
      return runtimeSteps
    }

    const runtimeByNumber = new Map(runtimeSteps.map((s) => [s.stepNumber, s]))

    return manifest.map(({ n, label }) => {
      const existing = runtimeByNumber.get(n)
      if (existing) {
        return {
          ...existing,
          stepTitle: existing.stepTitle?.trim() ? existing.stepTitle : label,
        }
      }
      return {
        stepNumber: n,
        stepTitle: label,
        status: "pending" as const,
        files: [],
      }
    })
  }, [snapshot, tasks, outputFiles])
}
