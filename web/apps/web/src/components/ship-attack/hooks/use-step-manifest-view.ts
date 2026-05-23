import type { PrimarySkillSnapshot, Task } from "@blade-hq/agent-kit/react"
import { useMemo } from "react"
import { deriveRuntimeSteps } from "../runtime-steps"
import type { StepInfo } from "../types"
import type { StepFilesMap } from "./use-output-files"

/**
 * 把主 skill 快照声明的"步骤清单"和运行态（Task 数组 + 产物文件）合成
 * 可渲染的 StepInfo 列表。
 *
 * 合成策略：
 * - 无快照或 stages 空：直接返回 runtime 推导结果（兜底；ShipAttackShell
 *   在此之前通常已因 unsupported 不渲染三栏）
 * - 有快照：以 stages.steps[].n 为骨架；runtime 已出现的 step 用 runtime 状态
 *   覆盖，未出现的 step 仍保留为 pending 占位，标题用 stage 里的 label
 * - 顺序：按 step.n 升序（沿用 frontmatter 声明的顺序）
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
      .flatMap((stage) => stage.steps.map((step) => ({ ...step, stageId: stage.id })))
      .sort((a, b) => a.n - b.n)
    if (manifest.length === 0) {
      return runtimeSteps
    }

    const runtimeByNumber = new Map(runtimeSteps.map((s) => [s.stepNumber, s]))

    return manifest.map(({ n, label, stageId }) => {
      const existing = runtimeByNumber.get(n)
      if (existing) {
        return {
          ...existing,
          stageId: existing.stageId ?? stageId,
          stepTitle: existing.stepTitle?.trim() ? existing.stepTitle : label,
        }
      }
      return {
        stepNumber: n,
        stageId,
        stepTitle: label,
        status: "pending" as const,
        files: [],
      }
    })
  }, [snapshot, tasks, outputFiles])
}
