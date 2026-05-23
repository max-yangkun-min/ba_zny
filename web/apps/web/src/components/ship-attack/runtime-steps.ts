import type { Task } from "@blade-hq/agent-kit/react"
import { computeGroups } from "../task/task-hierarchy"
import type { StepFilesMap } from "./hooks/use-output-files"
import type { StepInfo } from "./types"

/**
 * Step suffix → 中文 label 兜底表。
 *
 * 仅用于"没有声明 frontmatter.stages 的 skill"——它们没法从 SKILL.md
 * 拿到 step 标题，只能从输出目录名 `step{N}_{suffix}` 推。
 *
 * 对于声明了 stages 的 skill（如航母编队多轴反舰饱和打击），label 直接
 * 来自 frontmatter；这张表不再被使用。新 skill 推荐声明 stages。
 */
const LABEL_MAP: Record<string, string> = {
  situation: "态势分析",
  threat: "威胁识别",
  transit: "航渡部署",
  deployment: "兵力部署",
  weapons: "武器配置",
  "3d_strike": "立体打击",
  routes_tot: "航线规划",
  salvo: "齐射方案",
  overview: "综合态势",
  strike: "打击方案",
  assessment: "效果评估",
  plan: "行动计划",
  report: "报告生成",
  analysis: "分析研判",
  decision: "决策建议",
  defense: "防御部署",
  recon: "侦察预警",
}

export function formatStepLabel(dirName: string): string {
  const suffix = dirName.replace(/^step\d+_?/, "")
  if (!suffix) return dirName
  return LABEL_MAP[suffix] ?? suffix.replace(/_/g, " ")
}

/**
 * 从运行态推导 StepInfo 列表（仅含已经"出现过"的步骤）。
 *
 * 纯函数。原本写在 store.tsx 的 useDerivedSteps 里，抽出来供
 * useStepManifestView 与单测使用。
 */
export function deriveRuntimeSteps(tasks: Task[], stepFiles: StepFilesMap): StepInfo[] {
  const taskGroups = computeGroups(tasks)

  if (taskGroups.length > 0) {
    return taskGroups.map((group) => {
      const stepNumber = Number.parseInt(group.root.number.split(".")[0], 10) || 0
      const entry = stepFiles.get(stepNumber)
      return {
        stepNumber,
        stageId: null,
        stepTitle: entry ? formatStepLabel(entry.dirName) : group.root.goal,
        status: group.groupStatus,
        files: entry?.files ?? [],
      }
    })
  }

  if (stepFiles.size === 0) return []

  return Array.from(stepFiles.entries())
    .sort(([a], [b]) => a - b)
    .map(([stepNumber, entry]) => ({
      stepNumber,
      stageId: null,
      stepTitle: formatStepLabel(entry.dirName),
      status: "done" as const,
      files: entry.files,
    }))
}
