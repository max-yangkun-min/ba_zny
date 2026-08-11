import { useCallback, useEffect, useState } from "react"
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, XCircle } from "lucide-react"
import { apiFetchResponse } from "@/agent"
import {
  useSolutionCreatorStore,
  WIZARD_STEPS,
  type HealthIssue,
} from "../../../stores/solution-creator-store"
import { WizardFooter, WizardStepLayout } from "../wizard-ui"
import { joinSolutionPath, detectSolutionRoot, DEFAULT_SOLUTION_ROOT } from "../solution-workspace"

interface HealthCheckStepProps {
  sessionId: string
}

type CheckItem = {
  id: string
  label: string
  description: string
  status: "pass" | "fail" | "checking"
}

export function HealthCheckStep({ sessionId }: HealthCheckStepProps) {
  const runHealthCheck = useSolutionCreatorStore((s) => s.runHealthCheck)
  const setCurrentStep = useSolutionCreatorStore((s) => s.setCurrentStep)
  const markStepCompleted = useSolutionCreatorStore((s) => s.markStepCompleted)

  const [checking, setChecking] = useState(false)
  const [lastChecked, setLastChecked] = useState<Date | null>(null)
  const [checkResults, setCheckResults] = useState<CheckItem[]>([])
  const [errors, setErrors] = useState<HealthIssue[]>([])
  const [finished, setFinished] = useState(false)

  const handleRunCheck = useCallback(async () => {
    setChecking(true)
    setCheckResults([
      { id: "solution_yaml", label: "solution.yaml", description: "检查配置文件和必填字段", status: "checking" },
      { id: "role_yaml", label: "role.yaml", description: "检查角色配置文件", status: "checking" },
      { id: "agents_md", label: "AGENTS.md.j2", description: "检查提示词模板", status: "checking" },
      { id: "skills", label: "私有技能", description: "检查技能目录结构", status: "checking" },
      { id: "yaml_format", label: "YAML 格式", description: "检查 YAML 语法正确性", status: "checking" },
    ])

    try {
      // 先检查后端是否可达
      try {
        await apiFetchResponse("/api/health", {
          signal: AbortSignal.timeout(3000),
          expectOk: false,
        })
      } catch {
        setCheckResults((prev) =>
          prev.map((c) => ({ ...c, status: "fail" as const })),
        )
        setErrors([{ step: "health-check", field: "backend", message: "后端服务未就绪（端口 8020），请确认后端已启动", severity: "error" }])
        return
      }

      const result = await runHealthCheck(sessionId)
      const issues = [...result.validation_errors]

      // 细化检查
      const root = await detectSolutionRoot(sessionId) || DEFAULT_SOLUTION_ROOT

      // 检查 roles/ 下每个角色是否有 AGENTS.md.j2
      try {
        const rolesResp = await apiFetchResponse(
          `/api/sessions/${encodeURIComponent(sessionId)}/ls/${encodeURIComponent(joinSolutionPath(root, "roles"))}`,
          { expectOk: false },
        )
        if (rolesResp.ok) {
          const roleDirs = (await rolesResp.json()) as { name: string; is_dir: boolean }[]
          for (const dir of roleDirs.filter((d) => d.is_dir)) {
            const agentsResp = await apiFetchResponse(
              `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(joinSolutionPath(root, `roles/${dir.name}/AGENTS.md.j2`))}`,
              { expectOk: false },
            )
            if (!agentsResp.ok) {
              issues.push({
                step: "prompt-design",
                field: `roles/${dir.name}/AGENTS.md.j2`,
                message: `角色 ${dir.name} 缺少 AGENTS.md.j2`,
                severity: "error",
              })
            }
          }
        }
      } catch {
        // ignore
      }

      // 检查 skills/ 下每个目录是否有 SKILL.md
      try {
        const skillsResp = await apiFetchResponse(
          `/api/sessions/${encodeURIComponent(sessionId)}/ls/${encodeURIComponent(joinSolutionPath(root, "skills"))}`,
          { expectOk: false },
        )
        if (skillsResp.ok) {
          const skillDirs = (await skillsResp.json()) as { name: string; is_dir: boolean }[]
          for (const dir of skillDirs.filter((d) => d.is_dir)) {
            const skillMdResp = await apiFetchResponse(
              `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(joinSolutionPath(root, `skills/${dir.name}/SKILL.md`))}`,
              { expectOk: false },
            )
            if (!skillMdResp.ok) {
              issues.push({
                step: "skill-config",
                field: `skills/${dir.name}`,
                message: `技能 ${dir.name} 缺少 SKILL.md`,
                severity: "warning",
              })
            }
          }
        }
      } catch {
        // ignore
      }

      setErrors(issues)

      const results: CheckItem[] = [
        {
          id: "solution_yaml",
          label: "solution.yaml",
          description: "Solution 主配置文件",
          status: result.solution_yaml_exists ? "pass" : "fail",
        },
        {
          id: "role_yaml",
          label: "role.yaml",
          description: "角色配置文件",
          status: result.default_role_exists ? "pass" : "fail",
        },
        {
          id: "agents_md",
          label: "AGENTS.md.j2",
          description: "提示词模板",
          status: issues.some((i) => i.field?.includes("AGENTS.md.j2"))
            ? "fail"
            : result.solution_yaml_exists
              ? "pass"
              : "fail",
        },
        {
          id: "skills",
          label: "私有技能",
          description: "技能目录结构",
          status: issues.some((i) => i.step === "skill-config" && i.field?.includes("SKILL.md"))
            ? "fail"
            : "pass",
        },
        {
          id: "yaml_format",
          label: "YAML 格式",
          description: "YAML 语法正确性",
          status: issues.some((i) => i.field === "yaml_format")
            ? "fail"
            : result.solution_yaml_exists
              ? "pass"
              : "fail",
        },
      ]

      setCheckResults(results)
      setLastChecked(new Date())
    } finally {
      setChecking(false)
    }
  }, [sessionId, runHealthCheck])

  useEffect(() => {
    void handleRunCheck()
  }, [handleRunCheck])

  const hasErrors = errors.some((e) => e.severity === "error")
  const hasWarnings = errors.some((e) => e.severity === "warning")

  if (finished) {
    return (
      <WizardStepLayout title="验证测试" description="Solution 检查完成。">
        <div className="flex min-h-[300px] flex-col items-center justify-center text-center">
          <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-emerald-500/10">
            <CheckCircle2 size={32} className="text-emerald-500" />
          </div>
          <h3 className="text-lg font-semibold">检查完成</h3>
          <p className="mt-2 text-sm text-[hsl(var(--muted-foreground))]">
            {hasErrors
              ? "存在未修复的问题，建议返回对应步骤修正"
              : "所有检查通过，配置已保存到工作区"}
          </p>
          <button
            type="button"
            onClick={() => setFinished(false)}
            className="mt-6 rounded-lg border border-[hsl(var(--border))] px-4 py-2 text-sm transition-colors hover:bg-[hsl(var(--accent))]"
          >
            返回查看结果
          </button>
        </div>
      </WizardStepLayout>
    )
  }

  return (
    <WizardStepLayout
      title="验证测试"
      description="检查工作区文件完整性，确保格式正确。"
      footer={
        <WizardFooter
          onBack={() => setCurrentStep("prompt-design")}
          onPrimary={() => {
            if (!hasErrors) {
              for (const step of WIZARD_STEPS) {
                if (step.required) markStepCompleted(step.id)
              }
              setFinished(true)
            }
          }}
          primaryLabel={hasErrors ? "请先修复问题" : "完成"}
          primaryDisabled={hasErrors || checking}
        />
      }
    >
      <div className="space-y-6">
        {/* 检查项 */}
        <div className="space-y-3">
          {checkResults.map((item) => (
            <div
              key={item.id}
              className="flex items-center gap-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-3"
            >
              {item.status === "checking" ? (
                <Loader2 size={18} className="animate-spin text-[hsl(var(--muted-foreground))]" />
              ) : item.status === "pass" ? (
                <CheckCircle2 size={18} className="text-emerald-500" />
              ) : (
                <XCircle size={18} className="text-red-500" />
              )}
              <div className="flex-1">
                <p className="text-sm font-medium">{item.label}</p>
                <p className="text-xs text-[hsl(var(--muted-foreground))]">{item.description}</p>
              </div>
              <span className={`text-xs font-medium ${
                item.status === "pass" ? "text-emerald-500" : item.status === "checking" ? "text-[hsl(var(--muted-foreground))]" : "text-red-500"
              }`}>
                {item.status === "pass" ? "通过" : item.status === "checking" ? "检查中..." : "未通过"}
              </span>
            </div>
          ))}
        </div>

        {/* 问题列表 */}
        {errors.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-sm font-semibold">问题列表</h3>
            {errors.map((error, index) => (
              <div
                key={`${error.field}-${index}`}
                className={`rounded-xl border px-4 py-3 ${
                  error.severity === "error"
                    ? "border-red-500/30 bg-red-500/5"
                    : "border-amber-500/30 bg-amber-500/5"
                }`}
              >
                <div className="flex items-start gap-2">
                  {error.severity === "error" ? (
                    <XCircle size={16} className="mt-0.5 shrink-0 text-red-500" />
                  ) : (
                    <AlertTriangle size={16} className="mt-0.5 shrink-0 text-amber-500" />
                  )}
                  <div>
                    <p className="text-sm">{error.message}</p>
                    <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                      相关步骤：{WIZARD_STEPS.find((s) => s.id === error.step)?.label || error.step}
                    </p>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* 结果统计 */}
        <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm font-semibold">检查结果</p>
              <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                {checkResults.filter((c) => c.status === "pass").length} 通过，
                {checkResults.filter((c) => c.status === "fail").length} 未通过
                {hasWarnings ? "，存在警告" : ""}
              </p>
              {lastChecked && (
                <p className="mt-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                  上次检查：{lastChecked.toLocaleTimeString()}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={() => void handleRunCheck()}
              disabled={checking}
              className="inline-flex items-center gap-2 rounded-lg border border-[hsl(var(--border))] px-3 py-2 text-sm transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
            >
              {checking ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
              重新检查
            </button>
          </div>
        </div>
      </div>
    </WizardStepLayout>
  )
}
