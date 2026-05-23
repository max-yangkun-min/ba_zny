import { useSessionStore } from "@blade-hq/agent-kit/react"
import { Eye, FileText, FolderOpen, MousePointerClick } from "lucide-react"
import type { TaskGroupStatus } from "../../task/task-hierarchy"
import { useShipAttackStore } from "../store"
import { FigurePairCarousel, FileCard, pairFigureExplanation, sortFiles } from "./FileCard"

const STATUS_LABELS: Record<TaskGroupStatus, { label: string; className: string }> = {
  done: { label: "已完成", className: "bg-emerald-100 text-emerald-700" },
  in_progress: { label: "进行中", className: "bg-blue-100 text-blue-700" },
  pending: { label: "待执行", className: "bg-gray-100 text-gray-500" },
  failed: { label: "失败", className: "bg-red-100 text-red-700" },
}

export function RightPanel() {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const steps = useShipAttackStore((s) => s.steps)
  const selectedStepIndex = useShipAttackStore((s) => s.selectedStepIndex)

  const hasStep = selectedStepIndex != null && steps[selectedStepIndex]
  const step = hasStep ? steps[selectedStepIndex] : null
  const statusCfg = step ? STATUS_LABELS[step.status] : null
  const visibleFiles = step ? step.files.filter((f) => f.fileName !== "summary.md") : []
  const { pairs, unpaired, others } = pairFigureExplanation(visibleFiles)
  const standaloneFiles = sortFiles([...unpaired, ...others])
  const hasContent = pairs.length > 0 || standaloneFiles.length > 0

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Panel title */}
      <div className="flex-shrink-0 border-b border-[hsl(var(--border))]">
        <div className="flex items-center gap-2 bg-background px-4 py-3">
          <h3 className="font-semibold text-sm">过程展示</h3>
        </div>
      </div>

      {!sessionId ? (
        <div className="flex flex-1 flex-col items-center justify-center text-[hsl(var(--muted-foreground))]">
          <Eye size={32} className="mb-2 opacity-40" />
          <span className="text-sm">选择或创建一个会话</span>
        </div>
      ) : steps.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-6">
          <div className="max-w-xs rounded-2xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card))] px-6 py-8 text-center">
            <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">
              <FolderOpen size={20} />
            </div>
            <p className="text-sm font-medium text-[hsl(var(--foreground))]">步骤产物尚未生成</p>
            <p className="mt-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
              执行步骤出现后，右侧会按阶段展示文件与说明。
            </p>
          </div>
        </div>
      ) : !step ? (
        <div className="flex flex-1 items-center justify-center px-6">
          <div className="max-w-xs rounded-2xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card))] px-6 py-8 text-center">
            <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">
              <MousePointerClick size={20} />
            </div>
            <p className="text-sm font-medium text-[hsl(var(--foreground))]">
              点击左侧流程步骤查看产出文件
            </p>
            <p className="mt-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
              选中某个步骤后，这里会展示对应的文件卡片和状态。
            </p>
          </div>
        </div>
      ) : (
        <>
          {/* Step header */}
          <div className="flex-shrink-0 border-b">
            <div className="flex items-center gap-2 bg-background p-4 pb-3">
              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[hsl(var(--primary))] text-xs font-bold text-[hsl(var(--primary-foreground))]">
                {step.stepNumber}
              </span>
              <span className="flex-1 truncate text-sm font-medium text-[hsl(var(--foreground))]">
                {step.stepTitle}
              </span>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${statusCfg!.className}`}
              >
                {statusCfg!.label}
              </span>
            </div>
          </div>

          {/* File cards */}
          <div className="flex-1 overflow-y-auto p-4">
            {!hasContent ? (
              <div className="flex flex-col items-center justify-center py-16 text-[hsl(var(--muted-foreground))]">
                <FileText size={24} className="mb-2 opacity-40" />
                <span className="text-xs">该步骤暂无文件产出</span>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {pairs.length > 0 && (
                  <FigurePairCarousel
                    key={`${sessionId}:${step.stepNumber}`}
                    pairs={pairs}
                    sessionId={sessionId}
                  />
                )}
                {standaloneFiles.map((file) => (
                  <FileCard key={file.path} file={file} sessionId={sessionId} />
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
