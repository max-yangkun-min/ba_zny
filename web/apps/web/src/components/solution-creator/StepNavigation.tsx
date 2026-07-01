import { Check, Loader2, RefreshCw } from "lucide-react"
import type { WizardStepId, WizardStepConfig } from "../../stores/solution-creator-store"
import { useSolutionCreatorStore } from "../../stores/solution-creator-store"
import { formatSolutionRootLabel } from "./solution-workspace"
import { toast } from "sonner"

interface StepNavigationProps {
  steps: WizardStepConfig[]
  currentStep: WizardStepId
  completedSteps: Set<WizardStepId>
  sessionId: string
}

export function StepNavigation({ steps, currentStep, completedSteps, sessionId }: StepNavigationProps) {
  const setCurrentStep = useSolutionCreatorStore((s) => s.setCurrentStep)
  const syncFromWorkspace = useSolutionCreatorStore((s) => s.syncFromWorkspace)
  const isSyncing = useSolutionCreatorStore((s) => s.isSyncing)
  const lastSyncedAt = useSolutionCreatorStore((s) => s.lastSyncedAt)
  const solutionRoot = useSolutionCreatorStore((s) => s.solutionRoot)

  const requiredCount = steps.filter((step) => step.required).length
  const completedRequired = steps.filter((step) => step.required && completedSteps.has(step.id)).length

  return (
    <div className="shrink-0 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <div className="flex items-center justify-between gap-3 px-4 py-2.5">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold text-[hsl(var(--foreground))]">Solution 配置</h2>
          <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
            工作目录：{formatSolutionRootLabel(solutionRoot)} · 已完成 {completedRequired}/{requiredCount} 个必填步骤
            {lastSyncedAt ? ` · 上次同步 ${new Date(lastSyncedAt).toLocaleTimeString()}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={isSyncing}
            onClick={() => {
              void syncFromWorkspace(sessionId, { silent: false })
                .then((result) => {
                  const parts = [
                    result.hasSolutionYaml ? "solution.yaml" : null,
                    result.roleCount > 0 ? `${result.roleCount} 个角色` : null,
                    result.skillCount > 0 ? `${result.skillCount} 个技能` : null,
                  ].filter(Boolean)
                  toast.success(`已从 ${result.rootLabel} 同步${parts.length ? `：${parts.join("、")}` : ""}`)
                })
                .catch((error: unknown) => {
                  toast.error(error instanceof Error ? error.message : "同步失败")
                })
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[hsl(var(--border))] px-2.5 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            {isSyncing ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
            从工作区同步
          </button>
        </div>
      </div>

      <nav className="overflow-x-auto px-3 pb-2">
        <div className="flex min-w-max items-center gap-1">
          {steps.map((step, index) => {
            const isActive = currentStep === step.id
            const isCompleted = completedSteps.has(step.id)

            return (
              <button
                key={step.id}
                type="button"
                onClick={() => setCurrentStep(step.id)}
                className={`inline-flex items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors ${
                  isActive
                    ? "bg-[hsl(var(--accent))] font-medium text-[hsl(var(--foreground))] shadow-sm"
                    : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent)/45] hover:text-[hsl(var(--foreground))]"
                }`}
              >
                <span
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold ${
                    isCompleted
                      ? "bg-emerald-500 text-white"
                      : isActive
                        ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                        : "border border-[hsl(var(--border))]"
                  }`}
                >
                  {isCompleted ? <Check size={11} /> : index + 1}
                </span>
                <span>{step.label}</span>
                {!step.required ? (
                  <span className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] font-normal">
                    可选
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>
      </nav>
    </div>
  )
}
