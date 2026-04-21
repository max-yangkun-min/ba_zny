import type { SkillDetail, Task } from "@agent/core"
import { useMemo } from "react"
import { deriveRuntimeSteps } from "../runtime-steps"
import type { StepInfo } from "../types"
import type { StepFilesMap } from "./use-output-files"

/**
 * 把 frontmatter.stages 声明的"完整步骤骨架"和运行态推导的 StepInfo 合成
 * 一份完整列表。
 *
 * 设计意图（详见 design.md §4.3）：
 * - 没有声明 stages 的 skill：直接返回 runtime 推导结果（沿用旧行为）
 * - 声明了 stages 的 skill：以 stages.steps[].n 为骨架，未运行的 step 显示
 *   "未开始" + frontmatter.label；已运行的 step 优先用 runtime 的 title，
 *   仅在 runtime title 为空时回退到 frontmatter label
 */
export function useStepManifestView(
  skill: SkillDetail | undefined,
  tasks: Task[],
  outputFiles: StepFilesMap,
): StepInfo[] {
  return useMemo(() => {
    const runtimeSteps = deriveRuntimeSteps(tasks, outputFiles)

    const stages = skill?.stages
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
  }, [skill, tasks, outputFiles])
}
