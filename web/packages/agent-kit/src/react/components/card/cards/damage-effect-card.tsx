import type { CardComponentProps } from "../../../lib/card-registry"
import { useCardState } from "../../../hooks/use-card-state"
import { Download, Settings } from "lucide-react"
import { memo, useCallback, useMemo } from "react"

interface PlanDamageData {
  name: string
  metrics: Record<string, number>
}

interface DamageEffectCardPayload {
  title?: string
  plans: PlanDamageData[]
  weights: Record<string, number>
}

const calculateComprehensiveScore = (
  plan: PlanDamageData,
  weights: Record<string, number>,
): number => {
  let score = 0
  for (const [key, value] of Object.entries(plan.metrics)) {
    const weight = weights[key] || 0
    score += value * weight
  }
  return score
}

const normalizeWeights = (
  weights: Record<string, number>,
  changedKey: string,
  newValue: number,
): Record<string, number> => {
  const normalized = { ...weights }
  normalized[changedKey] = newValue

  const remainingWeight = 1 - newValue
  const otherWeightsSum = Object.entries(weights)
    .filter(([key]) => key !== changedKey)
    .reduce((sum, [, value]) => sum + value, 0)

  if (otherWeightsSum === 0) {
    const otherKeys = Object.keys(weights).filter((k) => k !== changedKey)
    const equalWeight = remainingWeight / otherKeys.length
    for (const key of otherKeys) {
      normalized[key] = equalWeight
    }
  } else {
    const scaleFactor = remainingWeight / otherWeightsSum
    for (const key of Object.keys(weights)) {
      if (key !== changedKey) {
        normalized[key] = weights[key] * scaleFactor
      }
    }
  }

  return normalized
}

const getPlanColor = (index: number) => {
  const colors = [
    { primary: "#0284c7", bg: "bg-sky-600", light: "bg-sky-900" },
    { primary: "#075985", bg: "bg-sky-800", light: "bg-sky-900" },
    { primary: "#0c4a6e", bg: "bg-sky-900", light: "bg-sky-900" },
  ]
  return colors[index % colors.length]
}

const DamageEffectControlPanel = memo(function DamageEffectControlPanel({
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
      link.download = `${card.title || "damage-effect"}.json`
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
          title="下载毁伤效果数据"
          className="flex items-center gap-1 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-sm text-[hsl(var(--foreground))]"
        >
          <Download className="h-4 w-4" />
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

const MatrixView = memo(function MatrixView({
  plans,
  displayBestPlan,
  weights,
  metricKeys,
}: {
  plans: PlanDamageData[]
  displayBestPlan: string | undefined
  weights: Record<string, number>
  metricKeys: string[]
}) {
  return (
    <div className="space-y-6">
      <h4 className="text-sm font-semibold">方案评估对比</h4>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b-2 border-[hsl(var(--border))]">
              <th className="p-2 text-left font-semibold">方案</th>
              {metricKeys.map((key) => (
                <th key={key} className="p-2 text-center font-semibold">
                  {key}
                </th>
              ))}
              <th className="p-2 text-center font-semibold">综合评分</th>
            </tr>
          </thead>
          <tbody>
            {plans.map((plan, planIndex) => {
              const colors = getPlanColor(planIndex)
              const isBest = plan.name === displayBestPlan
              const comprehensiveScore = calculateComprehensiveScore(plan, weights)

              return (
                <tr
                  key={planIndex}
                  className={`border-b border-[hsl(var(--border))] transition-all duration-300 ${isBest ? "bg-sky-950" : ""}`}
                >
                  <td className="border-r border-[hsl(var(--border))] p-2">
                    <div className="flex items-center gap-2">
                      <div className={`h-3 w-3 rounded ${colors.bg}`} />
                      <span className="font-semibold">{plan.name}</span>
                      {isBest && (
                        <span className="rounded-full bg-sky-600 px-2 py-0.5 text-xs text-white">
                          最优
                        </span>
                      )}
                    </div>
                  </td>
                  {metricKeys.map((key) => {
                    const value = plan.metrics[key] || 0
                    return (
                      <td key={key} className="p-2 text-center">
                        <span
                          className="font-mono font-semibold"
                          style={{
                            color:
                              value >= 80 ? "#0ea5e9" : value >= 65 ? "#0284c7" : "#075985",
                          }}
                        >
                          {value.toFixed(0)}%
                        </span>
                      </td>
                    )
                  })}
                  <td className="p-2 text-center">
                    <span className="text-base font-bold" style={{ color: colors.primary }}>
                      {comprehensiveScore.toFixed(1)}
                    </span>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {/* Comprehensive score summary */}
      <div className="grid grid-cols-2 gap-4">
        {plans.map((plan, index) => {
          const colors = getPlanColor(index)
          const isBest = plan.name === displayBestPlan
          const comprehensiveScore = calculateComprehensiveScore(plan, weights)

          return (
            <div
              key={index}
              className={`rounded-lg border p-4 transition-all duration-300 ${colors.light} ${
                isBest
                  ? "border-2 border-sky-600"
                  : "border-[hsl(var(--border))]"
              }`}
            >
              <div className="mb-2 flex items-center justify-between">
                <h4 className="font-semibold">{plan.name}</h4>
              </div>
              <div className="space-y-2 text-sm">
                {metricKeys.map((key) => (
                  <div key={key} className="flex justify-between">
                    <span className="text-[hsl(var(--muted-foreground))]">{key}</span>
                    <span className="font-bold">{(plan.metrics[key] || 0).toFixed(0)}%</span>
                  </div>
                ))}
                <div className="flex justify-between border-t border-[hsl(var(--border))] pt-2">
                  <span className="text-[hsl(var(--muted-foreground))]">综合评分</span>
                  <span className="text-lg font-bold" style={{ color: colors.primary }}>
                    {comprehensiveScore.toFixed(1)}
                  </span>
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
})

const WeightAdjustmentPanel = memo(function WeightAdjustmentPanel({
  cardId,
  initialWeights,
  metricKeys,
  onWeightChange,
}: {
  cardId: string
  initialWeights: Record<string, number>
  metricKeys: string[]
  onWeightChange: (weights: Record<string, number>) => void
}) {
  const [weights, setWeights] = useCardState<Record<string, number>>(
    `${cardId}-weights`,
    initialWeights,
  )

  const weightSum = useMemo(() => {
    return Object.values(weights).reduce((sum, w) => sum + w, 0)
  }, [weights])

  const handleWeightChange = useCallback(
    (key: string, newValue: number) => {
      const normalized = normalizeWeights(weights, key, newValue)
      setWeights(normalized)
      onWeightChange(normalized)
    },
    [weights, setWeights, onWeightChange],
  )

  return (
    <div className="space-y-4 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/30 p-4">
      <div className="flex items-center justify-between">
        <h4 className="flex items-center gap-2 text-sm font-bold">
          <Settings className="h-4 w-4" />
          权重调整
          <span className="ml-2 text-xs text-[hsl(var(--muted-foreground))]">
            (总和: {weightSum.toFixed(3)})
          </span>
        </h4>
      </div>

      <div className="space-y-3">
        {metricKeys.map((key) => {
          const weight = weights[key] || 0
          const initialWeight = initialWeights[key] || 0
          const hasChanged = Math.abs(weight - initialWeight) > 0.001

          return (
            <div key={key} className="space-y-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">{key}</span>
                  {hasChanged && (
                    <span className="text-xs text-sky-400">
                      ({initialWeight.toFixed(2)} → {weight.toFixed(2)})
                    </span>
                  )}
                </div>
                <span className="font-mono text-sm font-bold">{weight.toFixed(2)}</span>
              </div>
              <div className="flex items-center gap-3">
                <span className="w-8 text-right text-xs text-[hsl(var(--muted-foreground))]">
                  0
                </span>
                <input
                  type="range"
                  value={weight * 100}
                  onChange={(e) => handleWeightChange(key, Number(e.target.value) / 100)}
                  min={0}
                  max={100}
                  step={1}
                  className="flex-1"
                />
                <span className="w-8 text-xs text-[hsl(var(--muted-foreground))]">1</span>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
})

function DamageEffectCardComponent({ card }: CardComponentProps) {
  const payload = card.payload as DamageEffectCardPayload | undefined
  const title = card.title || payload?.title || "毁伤效果评估分析"

  const cardId = useMemo(() => {
    return `damage-effect-card-${card.id || "default"}`
  }, [card.id])

  const plans = useMemo(() => payload?.plans || [], [payload?.plans])
  const initialWeights = useMemo(() => payload?.weights || {}, [payload?.weights])

  const metricKeys = useMemo(() => {
    if (plans.length === 0) return []
    return Object.keys(plans[0].metrics)
  }, [plans])

  const [currentWeights, setCurrentWeights] = useCardState<Record<string, number>>(
    `${cardId}-current-weights`,
    initialWeights,
  )

  const calculatedBestPlan = useMemo(() => {
    if (plans.length === 0) return null
    const plansWithScores = plans.map((plan) => ({
      plan,
      score: calculateComprehensiveScore(plan, currentWeights),
    }))
    return plansWithScores.reduce((best, current) =>
      current.score > best.score ? current : best,
    ).plan
  }, [plans, currentWeights])

  const displayBestPlan = calculatedBestPlan?.name

  const handleWeightChange = useCallback(
    (newWeights: Record<string, number>) => {
      setCurrentWeights(newWeights)
    },
    [setCurrentWeights],
  )

  return (
    <div className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--card-foreground))]">
      <div className="px-6 pb-4 pt-6">
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-semibold">{title}</h3>
          <div className="flex items-center gap-4 text-sm text-[hsl(var(--muted-foreground))]">
            <span>方案数: {plans.length}</span>
            {displayBestPlan && (
              <span className="font-semibold text-sky-400">最优: {displayBestPlan}</span>
            )}
          </div>
        </div>
      </div>
      <div className="space-y-6 px-6 pb-6">
        <MatrixView
          plans={plans}
          displayBestPlan={displayBestPlan}
          weights={currentWeights}
          metricKeys={metricKeys}
        />

        <div className="border-t border-[hsl(var(--border))] pt-6">
          <WeightAdjustmentPanel
            cardId={cardId}
            initialWeights={initialWeights}
            metricKeys={metricKeys}
            onWeightChange={handleWeightChange}
          />
        </div>
      </div>
      <DamageEffectControlPanel cardId={cardId} card={card} />
    </div>
  )
}

export const DamageEffectCard = memo(DamageEffectCardComponent)
