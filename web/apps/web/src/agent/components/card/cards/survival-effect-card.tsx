import type { CardComponentProps } from "../../../lib/card-registry"
import { useCardState } from "../../../hooks/use-card-state"
import { memo, useCallback, useMemo } from "react"

interface PlanSurvivalData {
  planType: string
  ourDestroyed: number
  ourDamaged: number
  ourTotal: number
  lossRate: number
  missilesFired: number
  hitRate: number
  riskLevel: "low" | "medium" | "high"
}

interface SurvivalEffectCardPayload {
  title?: string
  plans: PlanSurvivalData[]
  bestPlan?: string
  analysis?: string
}

const planColors: Record<string, { primary: string; bg: string; light: string }> = {
  稳健型: { primary: "#0284c7", bg: "bg-sky-600", light: "bg-sky-900" },
  激进型: { primary: "#075985", bg: "bg-sky-800", light: "bg-sky-900" },
  均衡型: { primary: "#0ea5e9", bg: "bg-sky-500", light: "bg-sky-950" },
}

const riskLevelConfig = {
  low: { label: "低", color: "text-sky-500", bg: "bg-sky-950" },
  medium: { label: "中", color: "text-sky-600", bg: "bg-sky-900" },
  high: { label: "高", color: "text-sky-300", bg: "bg-sky-800" },
}

const defaultPlanColor = { primary: "#6b7280", bg: "bg-gray-500", light: "bg-gray-900" }

const SurvivalEffectControlPanel = memo(function SurvivalEffectControlPanel({
  cardId,
  card,
}: {
  cardId: string
  card: CardComponentProps["card"]
}) {
  const [showLog, setShowLog] = useCardState(`${cardId}-showLog`, false)

  const toggleShowLog = useCallback(() => {
    setShowLog(!showLog)
  }, [showLog, setShowLog])

  const handleDownload = useCallback(() => {
    try {
      const jsonContent = JSON.stringify(card, null, 2)
      const blob = new Blob([jsonContent], { type: "application/json" })
      const url = URL.createObjectURL(blob)
      const link = document.createElement("a")
      link.href = url
      link.download = `${card.title || "survival-effect"}.json`
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
      URL.revokeObjectURL(url)
    } catch (err) {
      console.error("下载失败:", err)
    }
  }, [card])

  return (
    <div className="border-t border-[hsl(var(--border))] p-4">
      <div className="flex gap-2">
        <button
          type="button"
          onClick={toggleShowLog}
          className={`rounded-md px-3 py-1.5 text-sm ${
            showLog
              ? "bg-[hsl(var(--accent))] text-[hsl(var(--accent-foreground))]"
              : "border border-[hsl(var(--border))] text-[hsl(var(--foreground))]"
          }`}
        >
          查看日志
        </button>
        <button
          type="button"
          onClick={handleDownload}
          title="下载生存效果数据"
          className="rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-sm text-[hsl(var(--foreground))]"
        >
          下载数据
        </button>
      </div>
      {showLog && (
        <div className="mt-4 rounded-lg bg-[hsl(var(--muted))] p-4">
          <h4 className="mb-2 text-sm font-semibold">LLM生成的源码：</h4>
          <div className="max-h-96 overflow-y-auto">
            <pre className="whitespace-pre-wrap text-xs">
              <code>{JSON.stringify(card, null, 2)}</code>
            </pre>
          </div>
        </div>
      )}
    </div>
  )
})

function SurvivalEffectCardComponent({ card }: CardComponentProps) {
  const payload = card.payload as SurvivalEffectCardPayload | undefined
  const title = card.title || payload?.title || "生存效果对比分析"

  const cardId = useMemo(() => {
    return `survival-effect-card-${card.id || "default"}`
  }, [card.id])

  const plans = useMemo(() => payload?.plans || [], [payload?.plans])
  const bestPlan = payload?.bestPlan
  const analysis = payload?.analysis

  const calculatedBestPlan = useMemo(() => {
    if (plans.length === 0) return null
    return plans.reduce((best, current) =>
      current.lossRate < best.lossRate ? current : best,
    )
  }, [plans])

  const displayBestPlan = bestPlan || calculatedBestPlan?.planType

  return (
    <div className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--card-foreground))]">
      <div className="px-6 pb-4 pt-6">
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-semibold">{title}</h3>
          <div className="flex gap-4 text-sm text-[hsl(var(--muted-foreground))]">
            <span>方案数: {plans.length}</span>
            {displayBestPlan && (
              <span className="font-semibold text-sky-400">最优: {displayBestPlan}</span>
            )}
          </div>
        </div>
      </div>
      <div className="space-y-6 px-6 pb-6">
        {/* Comparison Table */}
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b border-[hsl(var(--border))]">
                <th className="p-2 text-left">方案</th>
                <th className="p-2 text-center">摧毁</th>
                <th className="p-2 text-center">受损</th>
                <th className="p-2 text-center">损失率</th>
                <th className="p-2 text-center">导弹</th>
                <th className="p-2 text-center">命中率</th>
                <th className="p-2 text-center">风险</th>
              </tr>
            </thead>
            <tbody>
              {plans.map((plan, index) => {
                const colors = planColors[plan.planType] || defaultPlanColor
                const isBest = plan.planType === displayBestPlan
                const riskConfig = riskLevelConfig[plan.riskLevel]

                return (
                  <tr
                    key={index}
                    className={`border-b border-[hsl(var(--border))] ${isBest ? "bg-sky-950" : ""}`}
                  >
                    <td className="p-2">
                      <div className="flex items-center gap-2">
                        <div className={`h-3 w-3 rounded ${colors.bg}`} />
                        <span className="font-semibold">{plan.planType}</span>
                        {isBest && (
                          <span className="rounded-full bg-sky-600 px-2 py-0.5 text-xs text-white">
                            最优
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="p-2 text-center">
                      <span className="font-mono text-sky-400">{plan.ourDestroyed}</span>
                    </td>
                    <td className="p-2 text-center">
                      <span className="font-mono text-sky-500">{plan.ourDamaged}</span>
                    </td>
                    <td className="p-2 text-center">
                      <span className="font-bold" style={{ color: colors.primary }}>
                        {plan.lossRate.toFixed(1)}%
                      </span>
                    </td>
                    <td className="p-2 text-center">
                      <span className="font-mono">{plan.missilesFired}枚</span>
                    </td>
                    <td className="p-2 text-center">
                      <span className="font-bold text-sky-400">{plan.hitRate}%</span>
                    </td>
                    <td className="p-2 text-center">
                      <div className="flex items-center justify-center gap-1">
                        <span className={riskConfig.color}>{riskConfig.label}</span>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>

        {/* Loss Rate Comparison Chart */}
        <div className="space-y-3">
          <h4 className="text-sm font-semibold">损失率对比（越低越好）</h4>
          {plans.map((plan, index) => {
            const colors = planColors[plan.planType] || defaultPlanColor

            return (
              <div key={index} className="space-y-1">
                <div className="flex justify-between text-sm">
                  <span className="font-semibold">{plan.planType}</span>
                  <span className="font-mono">{plan.lossRate.toFixed(1)}%</span>
                </div>
                <div className="h-6 overflow-hidden rounded-full bg-[hsl(var(--muted))]">
                  <div
                    className={`flex h-full items-center justify-end pr-2 transition-all duration-500 ${colors.bg}`}
                    style={{ width: `${Math.min(plan.lossRate, 100)}%` }}
                  >
                    <span className="text-xs font-semibold text-white">
                      {plan.ourDestroyed + plan.ourDamaged}/{plan.ourTotal}
                    </span>
                  </div>
                </div>
              </div>
            )
          })}
        </div>

        {/* Detailed Stats Grid */}
        <div className="grid grid-cols-3 gap-4">
          {plans.map((plan, index) => {
            const colors = planColors[plan.planType] || defaultPlanColor
            const isBest = plan.planType === displayBestPlan
            const riskConfig = riskLevelConfig[plan.riskLevel]
            const efficiency = plan.hitRate / (plan.lossRate + 1)

            return (
              <div
                key={index}
                className={`rounded-lg border p-4 ${colors.light} ${
                  isBest ? "border-sky-600" : "border-[hsl(var(--border))]"
                }`}
              >
                <div className="mb-2 flex items-center justify-between">
                  <h4 className="font-semibold">{plan.planType}</h4>
                  {isBest && <span className="text-xs text-sky-400">★</span>}
                </div>
                <div className="space-y-1 text-sm">
                  <div className="flex justify-between">
                    <span className="text-[hsl(var(--muted-foreground))]">摧毁</span>
                    <span className="font-bold text-sky-400">{plan.ourDestroyed}个</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[hsl(var(--muted-foreground))]">受损</span>
                    <span className="font-bold text-sky-500">{plan.ourDamaged}个</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[hsl(var(--muted-foreground))]">总计</span>
                    <span className="font-bold">{plan.ourTotal}个</span>
                  </div>
                  <div className="flex justify-between border-t border-[hsl(var(--border))] pt-2">
                    <span className="text-[hsl(var(--muted-foreground))]">损失率</span>
                    <span className="text-lg font-bold" style={{ color: colors.primary }}>
                      {plan.lossRate.toFixed(1)}%
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[hsl(var(--muted-foreground))]">导弹</span>
                    <span className="font-bold">{plan.missilesFired}枚</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[hsl(var(--muted-foreground))]">命中率</span>
                    <span className="font-bold text-sky-400">{plan.hitRate}%</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[hsl(var(--muted-foreground))]">效费比</span>
                    <span className="font-bold">{efficiency.toFixed(2)}</span>
                  </div>
                  <div
                    className={`mt-2 flex items-center justify-center gap-1 rounded p-2 ${riskConfig.bg}`}
                  >
                    <span className={`font-semibold ${riskConfig.color}`}>
                      风险{riskConfig.label}
                    </span>
                  </div>
                </div>
              </div>
            )
          })}
        </div>

        {/* Risk Level Summary */}
        <div className="grid grid-cols-3 gap-4">
          {Object.entries(riskLevelConfig).map(([level, config]) => {
            const count = plans.filter((p) => p.riskLevel === level).length

            return (
              <div key={level} className={`rounded-lg p-3 ${config.bg}`}>
                <div className="flex items-center gap-2">
                  <div>
                    <div className={`text-xs ${config.color}`}>风险{config.label}</div>
                    <div className="text-xl font-bold">{count}个方案</div>
                  </div>
                </div>
              </div>
            )
          })}
        </div>

        {/* Analysis Text */}
        {analysis && (
          <div className="rounded-lg border border-sky-800 bg-sky-950 p-4">
            <div className="flex gap-2">
              <div className="flex-1">
                <h4 className="mb-1 text-sm font-semibold">分析结论</h4>
                <p className="text-sm text-[hsl(var(--muted-foreground))]">{analysis}</p>
              </div>
            </div>
          </div>
        )}
      </div>
      <SurvivalEffectControlPanel cardId={cardId} card={card} />
    </div>
  )
}

export const SurvivalEffectCard = memo(SurvivalEffectCardComponent)
