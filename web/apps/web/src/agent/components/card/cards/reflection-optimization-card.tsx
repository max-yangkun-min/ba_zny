import type { CardComponentProps } from "../../../lib/card-registry"
import { AlertCircle, ArrowRight, ChevronDown, ChevronUp, Lightbulb, TrendingUp } from "lucide-react"
import { useState } from "react"

interface Problem {
  category: string
  description: string
  rootCause: string
}

interface Improvement {
  category: string
  description: string
  expectedEffect: string
}

interface OptimizationMetrics {
  achievementRate: number
  lossRate: number
  costBenefit: number
  riskLevel: "low" | "medium" | "high"
}

interface PlanOptimization {
  planType: string
  problems: Problem[]
  improvements: Improvement[]
  beforeOptimization: OptimizationMetrics
  afterOptimization: OptimizationMetrics
}

interface ReflectionSummary {
  keyFindings: string[]
  optimizationStrategy: string
  nextSteps: string[]
}

interface ReflectionOptimizationCardPayload {
  plans: PlanOptimization[]
  reflectionSummary: ReflectionSummary
}

const getRiskLevelColor = (level: "low" | "medium" | "high") => {
  switch (level) {
    case "low":
      return "bg-green-900 text-green-200"
    case "medium":
      return "bg-yellow-900 text-yellow-200"
    case "high":
      return "bg-red-900 text-red-200"
  }
}

const getRiskLevelText = (level: "low" | "medium" | "high") => {
  switch (level) {
    case "low":
      return "低"
    case "medium":
      return "中"
    case "high":
      return "高"
  }
}

function MetricsComparison({
  before,
  after,
}: {
  before: OptimizationMetrics
  after: OptimizationMetrics
}) {
  const getDelta = (beforeVal: number, afterVal: number, isLower = false) => {
    const delta = afterVal - beforeVal
    const isImprovement = isLower ? delta < 0 : delta > 0
    return {
      value: Math.abs(delta).toFixed(1),
      isImprovement,
      color: isImprovement ? "text-green-400" : "text-red-400",
    }
  }

  const achievementDelta = getDelta(before.achievementRate, after.achievementRate)
  const lossDelta = getDelta(before.lossRate, after.lossRate, true)
  const costBenefitDelta = getDelta(before.costBenefit, after.costBenefit)

  return (
    <div className="mt-4 grid grid-cols-2 gap-4">
      <div className="space-y-3">
        <div className="text-sm font-medium text-[hsl(var(--muted-foreground))]">优化前</div>
        <div className="space-y-2 text-sm">
          <div className="flex justify-between">
            <span>目标达成率:</span>
            <span className="font-medium">{before.achievementRate}%</span>
          </div>
          <div className="flex justify-between">
            <span>我方损失率:</span>
            <span className="font-medium">{before.lossRate}%</span>
          </div>
          <div className="flex justify-between">
            <span>成本效益比:</span>
            <span className="font-medium">{before.costBenefit.toFixed(1)}</span>
          </div>
          <div className="flex justify-between">
            <span>风险等级:</span>
            <span
              className={`rounded-full px-2 py-0.5 text-xs ${getRiskLevelColor(before.riskLevel)}`}
            >
              {getRiskLevelText(before.riskLevel)}
            </span>
          </div>
        </div>
      </div>

      <div className="space-y-3">
        <div className="text-sm font-medium text-[hsl(var(--muted-foreground))]">
          优化后（预期）
        </div>
        <div className="space-y-2 text-sm">
          <div className="flex items-center justify-between">
            <span>目标达成率:</span>
            <div className="flex items-center gap-2">
              <span className="font-medium">{after.achievementRate}%</span>
              {achievementDelta.value !== "0.0" && (
                <span className={`text-xs ${achievementDelta.color}`}>
                  {achievementDelta.isImprovement ? "+" : "-"}
                  {achievementDelta.value}%
                </span>
              )}
            </div>
          </div>
          <div className="flex items-center justify-between">
            <span>我方损失率:</span>
            <div className="flex items-center gap-2">
              <span className="font-medium">{after.lossRate}%</span>
              {lossDelta.value !== "0.0" && (
                <span className={`text-xs ${lossDelta.color}`}>
                  {lossDelta.isImprovement ? "-" : "+"}
                  {lossDelta.value}%
                </span>
              )}
            </div>
          </div>
          <div className="flex items-center justify-between">
            <span>成本效益比:</span>
            <div className="flex items-center gap-2">
              <span className="font-medium">{after.costBenefit.toFixed(1)}</span>
              {costBenefitDelta.value !== "0.0" && (
                <span className={`text-xs ${costBenefitDelta.color}`}>
                  {costBenefitDelta.isImprovement ? "+" : "-"}
                  {costBenefitDelta.value}
                </span>
              )}
            </div>
          </div>
          <div className="flex justify-between">
            <span>风险等级:</span>
            <span
              className={`rounded-full px-2 py-0.5 text-xs ${getRiskLevelColor(after.riskLevel)}`}
            >
              {getRiskLevelText(after.riskLevel)}
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}

function PlanOptimizationSection({ plan }: { plan: PlanOptimization }) {
  const [isOpen, setIsOpen] = useState(false)

  return (
    <div className="rounded-lg border border-[hsl(var(--border))] p-4 transition-colors hover:bg-[hsl(var(--accent))]/50">
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className="flex w-full items-center justify-between"
      >
        <div className="flex items-center gap-3">
          <div className="text-lg font-semibold">{plan.planType}</div>
          <span className="rounded-full border border-[hsl(var(--border))] px-2 py-0.5 text-xs">
            {plan.problems.length} 个问题
          </span>
          <span className="rounded-full border border-[hsl(var(--border))] bg-sky-950 px-2 py-0.5 text-xs">
            {plan.improvements.length} 项改进
          </span>
        </div>
        {isOpen ? (
          <ChevronUp className="h-5 w-5 text-[hsl(var(--muted-foreground))]" />
        ) : (
          <ChevronDown className="h-5 w-5 text-[hsl(var(--muted-foreground))]" />
        )}
      </button>

      {isOpen && (
        <div className="mt-4 space-y-4">
          {/* Problems */}
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-sm font-medium">
              <AlertCircle className="h-4 w-4 text-orange-500" />
              <span>问题识别与根因分析</span>
            </div>
            <div className="space-y-2 pl-6">
              {plan.problems.map((problem, idx) => (
                <div
                  key={idx}
                  className="space-y-1 border-l-2 border-orange-400 py-2 pl-3"
                >
                  <div className="text-sm font-medium text-orange-400">
                    {problem.category}
                  </div>
                  <div className="break-words text-sm text-[hsl(var(--muted-foreground))]">
                    {problem.description}
                  </div>
                  <div className="break-words text-xs italic text-[hsl(var(--muted-foreground))]">
                    根本原因：{problem.rootCause}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="border-t border-[hsl(var(--border))]" />

          {/* Improvements */}
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-sm font-medium">
              <Lightbulb className="h-4 w-4 text-sky-500" />
              <span>针对性改进建议</span>
            </div>
            <div className="space-y-2 pl-6">
              {plan.improvements.map((improvement, idx) => (
                <div
                  key={idx}
                  className="space-y-1 border-l-2 border-sky-400 py-2 pl-3"
                >
                  <div className="text-sm font-medium text-sky-400">
                    {improvement.category}
                  </div>
                  <div className="break-words text-sm text-[hsl(var(--muted-foreground))]">
                    {improvement.description}
                  </div>
                  <div className="flex items-center gap-1 text-xs text-green-400">
                    <TrendingUp className="h-3 w-3 shrink-0" />
                    <span className="break-words">
                      预期效果：{improvement.expectedEffect}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="border-t border-[hsl(var(--border))]" />

          {/* Before/After Comparison */}
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-sm font-medium">
              <ArrowRight className="h-4 w-4 text-purple-500" />
              <span>优化前后对比</span>
            </div>
            <MetricsComparison
              before={plan.beforeOptimization}
              after={plan.afterOptimization}
            />
          </div>
        </div>
      )}
    </div>
  )
}

export function ReflectionOptimizationCard({ card }: CardComponentProps) {
  const payload = card.payload as ReflectionOptimizationCardPayload | undefined

  if (!payload) {
    return (
      <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--card-foreground))]">
        <div className="px-6 pt-6">
          <h3 className="text-lg font-semibold">{card.title || "智能反思与方案优化"}</h3>
        </div>
        <div className="px-6 pb-6 pt-4">
          <div className="text-[hsl(var(--muted-foreground))]">无有效数据</div>
        </div>
      </div>
    )
  }

  const { plans, reflectionSummary } = payload

  return (
    <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--card-foreground))]">
      <div className="px-6 pt-6">
        <h3 className="flex items-center gap-2 text-lg font-semibold">
          <Lightbulb className="h-5 w-5 text-yellow-500" />
          {card.title || "智能反思与方案优化"}
        </h3>
      </div>
      <div className="space-y-6 px-6 pb-6 pt-4">
        {/* Plan optimization details */}
        <div className="space-y-3">
          {plans.map((plan, idx) => (
            <PlanOptimizationSection key={idx} plan={plan} />
          ))}
        </div>

        <div className="my-6 border-t border-[hsl(var(--border))]" />

        {/* Reflection Summary */}
        <div className="space-y-4">
          <div className="text-base font-semibold">反思总结</div>

          {/* Key Findings */}
          <div className="space-y-2">
            <div className="text-sm font-medium text-[hsl(var(--muted-foreground))]">
              关键发现
            </div>
            <ul className="space-y-1 pl-5">
              {reflectionSummary.keyFindings.map((finding, idx) => (
                <li
                  key={idx}
                  className="list-disc break-words text-sm text-[hsl(var(--muted-foreground))] marker:text-orange-500"
                >
                  {finding}
                </li>
              ))}
            </ul>
          </div>

          {/* Optimization Strategy */}
          <div className="space-y-2">
            <div className="text-sm font-medium text-[hsl(var(--muted-foreground))]">
              优化策略
            </div>
            <div className="whitespace-pre-wrap break-words rounded-md border border-sky-800 bg-sky-950 p-3 text-sm">
              {reflectionSummary.optimizationStrategy}
            </div>
          </div>

          {/* Next Steps */}
          <div className="space-y-2">
            <div className="text-sm font-medium text-[hsl(var(--muted-foreground))]">
              后续步骤
            </div>
            <ol className="space-y-1 pl-5">
              {reflectionSummary.nextSteps.map((step, idx) => (
                <li
                  key={idx}
                  className="list-decimal break-words text-sm text-[hsl(var(--muted-foreground))] marker:font-medium marker:text-sky-500"
                >
                  {step}
                </li>
              ))}
            </ol>
          </div>
        </div>
      </div>
    </div>
  )
}
