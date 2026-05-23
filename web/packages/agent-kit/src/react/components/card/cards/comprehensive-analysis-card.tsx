import { Shield, Target, TrendingUp, Trophy } from "lucide-react"
import { useMemo } from "react"
import type { CardComponentProps } from "../../../lib/card-registry"

interface PlanComprehensiveData {
  planType?: string
  name?: string
  enemyCasualtyRate: number
  ourLossRate: number
  costBenefit: number
  efficiencyRatio?: number
  efficiency?: number
  riskLevel: "low" | "medium" | "high"
  feasibility: number | "low" | "medium" | "high"
  feasibilityScore?: number
  survival?: number
}

interface DecisionPoint {
  title?: string
  point?: string
  description?: string
  tradeoffs?: string[]
}

interface ComprehensiveAnalysisCardPayload {
  title?: string
  plans: PlanComprehensiveData[]
  recommendedPlan?: string
  alternativePlans?: Array<{ planType?: string; name?: string; reason?: string; description?: string; advantage?: string; disadvantage?: string }>
  decisionPoints?: DecisionPoint[]
  analysis?: string
}

const COLOR_PALETTE = [
  { primary: "#3b82f6", bg: "bg-blue-500", light: "bg-blue-900", border: "border-blue-500" },
  { primary: "#ef4444", bg: "bg-red-500", light: "bg-red-900", border: "border-red-500" },
  { primary: "#10b981", bg: "bg-green-500", light: "bg-green-900", border: "border-green-500" },
  { primary: "#f59e0b", bg: "bg-amber-500", light: "bg-amber-900", border: "border-amber-500" },
  { primary: "#8b5cf6", bg: "bg-purple-500", light: "bg-purple-900", border: "border-purple-500" },
  { primary: "#ec4899", bg: "bg-pink-500", light: "bg-pink-900", border: "border-pink-500" },
  { primary: "#06b6d4", bg: "bg-cyan-500", light: "bg-cyan-900", border: "border-cyan-500" },
]

const ALT_COLOR_PALETTE = [
  { bg: "bg-sky-600", light: "bg-sky-900" },
  { bg: "bg-sky-800", light: "bg-sky-900" },
  { bg: "bg-sky-500", light: "bg-sky-950" },
  { bg: "bg-sky-700", light: "bg-sky-900" },
  { bg: "bg-sky-400", light: "bg-sky-950" },
]

const getPlanColor = (index: number) => COLOR_PALETTE[index % COLOR_PALETTE.length]
const getAltPlanColor = (index: number) => ALT_COLOR_PALETTE[index % ALT_COLOR_PALETTE.length]

const levelColors = {
  low: "text-sky-300",
  medium: "text-sky-500",
  high: "text-sky-400",
}

const getRiskLabel = (level: "low" | "medium" | "high") => {
  switch (level) {
    case "low":
      return "低"
    case "medium":
      return "中"
    case "high":
      return "高"
  }
}

function normalizePlan(p: PlanComprehensiveData) {
  const effRatio = p.efficiencyRatio ?? p.efficiency ?? 0
  const feasNum = typeof p.feasibility === "number" ? p.feasibility : p.feasibility === "high" ? 90 : p.feasibility === "medium" ? 60 : 30
  return {
    ...p,
    planType: p.planType ?? p.name ?? "未命名方案",
    efficiencyRatio: effRatio,
    feasibilityScore: p.feasibilityScore ?? feasNum,
    survival: p.survival ?? Math.max(0, 100 - p.ourLossRate),
  }
}

export function ComprehensiveAnalysisCard({ card }: CardComponentProps) {
  const payload = card.payload as ComprehensiveAnalysisCardPayload | undefined
  const title = card.title || payload?.title || "综合分析对比"

  const plans = useMemo(() => (payload?.plans || []).map(normalizePlan), [payload?.plans])
  const recommendedPlan = payload?.recommendedPlan
  const alternativePlans = payload?.alternativePlans || []
  const decisionPoints = payload?.decisionPoints || []
  const analysis = payload?.analysis

  const calculatedBestPlan = useMemo(() => {
    if (plans.length === 0) return null
    return plans.reduce((best, current) =>
      current.costBenefit > best.costBenefit ? current : best,
    )
  }, [plans])

  const displayRecommendedPlan = recommendedPlan || calculatedBestPlan?.planType

  const bestMetrics = useMemo(() => {
    if (plans.length === 0) return {}
    return {
      casualty: plans.reduce((best, current) =>
        current.enemyCasualtyRate > best.enemyCasualtyRate ? current : best,
      ).planType,
      loss: plans.reduce((best, current) =>
        current.ourLossRate < best.ourLossRate ? current : best,
      ).planType,
      costBenefit: plans.reduce((best, current) =>
        current.costBenefit > best.costBenefit ? current : best,
      ).planType,
      efficiency: plans.reduce((best, current) =>
        current.efficiencyRatio > best.efficiencyRatio ? current : best,
      ).planType,
    }
  }, [plans])

  // Radar chart configuration
  const radarSize = 400
  const radarCenter = radarSize / 2
  const radarRadius = radarSize / 2 - 60
  const maxCostBenefit = Math.max(100, ...plans.map((p) => p.costBenefit ?? 0))
  const axes = [
    { key: "enemyCasualtyRate", label: "目标达成", max: 100 },
    { key: "efficiencyRatio", label: "作战效率", max: 100 },
    { key: "costBenefit", label: "效费比", max: maxCostBenefit },
    { key: "survival", label: "生存能力", max: 100 },
    { key: "feasibilityScore", label: "可行性", max: 100 },
  ]
  const angleStep = (2 * Math.PI) / axes.length

  const getPoint = (axisIndex: number, value: number, max: number) => {
    const angle = axisIndex * angleStep - Math.PI / 2
    const r = (value / max) * radarRadius
    return {
      x: radarCenter + r * Math.cos(angle),
      y: radarCenter + r * Math.sin(angle),
    }
  }

  const generatePath = (plan: ReturnType<typeof normalizePlan>) => {
    const values = [
      plan.enemyCasualtyRate ?? 0,
      plan.efficiencyRatio ?? 0,
      plan.costBenefit ?? 0,
      plan.survival ?? 0,
      plan.feasibilityScore ?? 0,
    ]

    const points = values.map((value, index) => {
      const max = axes[index].max
      return getPoint(index, value, max)
    })

    return `${points.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ")} Z`
  }

  return (
    <div className="rounded-lg border border-white/10 bg-white/5">
      {/* Header */}
      <div className="p-4 border-b border-white/10">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-lg text-foreground">{title}</h3>
          <div className="flex gap-4 text-sm text-muted-foreground">
            <span>方案数: {plans.length}</span>
            {displayRecommendedPlan && (
              <span className="flex items-center gap-1 text-sky-400 font-semibold">
                <Trophy className="h-4 w-4" />
                推荐: {displayRecommendedPlan}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="p-4 space-y-6">
        {/* Comparison Table */}
        <div className="overflow-x-auto">
          <table className="w-full text-sm border-collapse">
            <thead>
              <tr className="border-b border-white/10">
                <th className="text-left p-2 text-secondary-foreground">指标</th>
                {plans.map((plan) => (
                  <th key={plan.planType} className="text-center p-2 text-secondary-foreground">
                    {plan.planType}
                  </th>
                ))}
                <th className="text-center p-2 text-secondary-foreground">最优</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-white/10">
                <td className="p-2 flex items-center gap-2 text-secondary-foreground">
                  <Target className="h-4 w-4 text-muted-foreground" />
                  <span>目标达成率</span>
                </td>
                {plans.map((plan) => {
                  const isBest = plan.planType === bestMetrics.casualty
                  return (
                    <td
                      key={plan.planType}
                      className={`text-center p-2 ${isBest ? "bg-sky-950" : ""}`}
                    >
                      <span className={`font-bold ${isBest ? "text-sky-400" : "text-foreground"}`}>
                        {plan.enemyCasualtyRate.toFixed(1)}%
                      </span>
                    </td>
                  )
                })}
                <td className="text-center p-2 font-semibold text-foreground">
                  {bestMetrics.casualty}
                </td>
              </tr>
              <tr className="border-b border-white/10">
                <td className="p-2 flex items-center gap-2 text-secondary-foreground">
                  <Shield className="h-4 w-4 text-muted-foreground" />
                  <span>我方损失率</span>
                </td>
                {plans.map((plan) => {
                  const isBest = plan.planType === bestMetrics.loss
                  return (
                    <td
                      key={plan.planType}
                      className={`text-center p-2 ${isBest ? "bg-sky-950" : ""}`}
                    >
                      <span className={`font-bold ${isBest ? "text-sky-400" : "text-foreground"}`}>
                        {plan.ourLossRate.toFixed(1)}%
                      </span>
                    </td>
                  )
                })}
                <td className="text-center p-2 font-semibold text-foreground">
                  {bestMetrics.loss}
                </td>
              </tr>
              <tr className="border-b border-white/10">
                <td className="p-2 flex items-center gap-2 text-secondary-foreground">
                  <TrendingUp className="h-4 w-4 text-muted-foreground" />
                  <span>成本效益比</span>
                </td>
                {plans.map((plan) => {
                  const isBest = plan.planType === bestMetrics.costBenefit
                  return (
                    <td
                      key={plan.planType}
                      className={`text-center p-2 ${isBest ? "bg-sky-950" : ""}`}
                    >
                      <span className={`font-bold ${isBest ? "text-sky-400" : "text-foreground"}`}>
                        {plan.costBenefit.toFixed(2)}
                      </span>
                    </td>
                  )
                })}
                <td className="text-center p-2 font-semibold text-foreground">
                  {bestMetrics.costBenefit}
                </td>
              </tr>
              <tr className="border-b border-white/10">
                <td className="p-2 text-secondary-foreground">风险等级</td>
                {plans.map((plan) => (
                  <td key={plan.planType} className="text-center p-2">
                    <span className={`font-semibold ${levelColors[plan.riskLevel]}`}>
                      {getRiskLabel(plan.riskLevel)}
                    </span>
                  </td>
                ))}
                <td className="text-center p-2 text-muted-foreground">-</td>
              </tr>
              <tr className="border-b border-white/10">
                <td className="p-2 text-secondary-foreground">可行性</td>
                {plans.map((plan) => {
                  const fLabel = typeof plan.feasibility === "number"
                    ? `${plan.feasibility}%`
                    : getRiskLabel(plan.feasibility)
                  const fColor = typeof plan.feasibility === "number"
                    ? "text-foreground"
                    : levelColors[plan.feasibility]
                  return (
                    <td key={plan.planType} className="text-center p-2">
                      <span className={`font-semibold ${fColor}`}>{fLabel}</span>
                    </td>
                  )
                })}
                <td className="text-center p-2 text-muted-foreground">-</td>
              </tr>
            </tbody>
          </table>
        </div>

        {/* Recommended Plan */}
        {displayRecommendedPlan && (
          <div className="p-4 bg-gradient-to-r from-sky-950 to-sky-900 rounded-lg border-2 border-sky-500">
            <div className="flex items-start gap-3">
              <Trophy className="h-6 w-6 text-sky-400 flex-shrink-0 mt-1" />
              <div className="flex-1">
                <h3 className="text-lg font-bold text-sky-300 mb-2">
                  首选方案：{displayRecommendedPlan}
                </h3>
                {analysis && <p className="text-sm text-muted-foreground">{analysis}</p>}
                {(() => {
                  const plan = plans.find((p) => p.planType === displayRecommendedPlan)
                  if (!plan) return null
                  return (
                    <div className="mt-3 grid grid-cols-4 gap-2 text-sm">
                      <div className="p-2 bg-muted rounded">
                        <div className="text-xs text-muted-foreground">达成率</div>
                        <div className="font-bold text-sky-400">
                          {plan.enemyCasualtyRate.toFixed(1)}%
                        </div>
                      </div>
                      <div className="p-2 bg-muted rounded">
                        <div className="text-xs text-muted-foreground">损失率</div>
                        <div className="font-bold text-sky-400">
                          {plan.ourLossRate.toFixed(1)}%
                        </div>
                      </div>
                      <div className="p-2 bg-muted rounded">
                        <div className="text-xs text-muted-foreground">效益比</div>
                        <div className="font-bold text-sky-400">
                          {plan.costBenefit.toFixed(2)}
                        </div>
                      </div>
                      <div className="p-2 bg-muted rounded">
                        <div className="text-xs text-muted-foreground">风险</div>
                        <div className="font-bold text-sky-400">
                          {getRiskLabel(plan.riskLevel)}
                        </div>
                      </div>
                    </div>
                  )
                })()}
              </div>
            </div>
          </div>
        )}

        {/* Alternative Plans */}
        {alternativePlans.length > 0 && (
          <div className="space-y-2">
            <h4 className="text-sm font-semibold text-foreground">备选方案</h4>
            {alternativePlans.map((alt, index) => {
              const colors = getAltPlanColor(index)
              return (
                <div key={index} className={`p-3 rounded-lg border border-white/10 ${colors.light}`}>
                  <div className="flex items-center gap-2 mb-1">
                    <div className={`w-3 h-3 rounded ${colors.bg}`} />
                    <span className="font-semibold text-foreground">{alt.planType ?? alt.name}</span>
                  </div>
                  <p className="text-sm text-muted-foreground">{alt.reason ?? alt.description}</p>
                  {alt.advantage && <p className="text-xs text-sky-400 mt-1">优势: {alt.advantage}</p>}
                  {alt.disadvantage && <p className="text-xs text-muted-foreground mt-0.5">劣势: {alt.disadvantage}</p>}
                </div>
              )
            })}
          </div>
        )}

        {/* Decision Points */}
        {decisionPoints.length > 0 && (
          <div className="space-y-4">
            <h4 className="text-sm font-semibold text-foreground">关键决策点</h4>
            {decisionPoints.map((point, index) => (
              <div
                key={index}
                className="p-4 bg-card rounded-lg border border-border"
              >
                <h5 className="font-semibold mb-2 text-foreground">{point.title ?? point.point}</h5>
                {point.description && <p className="text-sm text-muted-foreground mb-3">{point.description}</p>}
                <div className="space-y-1">
                  <div className="text-xs font-semibold text-muted-foreground">权衡考虑：</div>
                  {(point.tradeoffs ?? []).map((tradeoff, i) => (
                    <div key={i} className="flex gap-2 text-sm">
                      <span className="text-muted-foreground">•</span>
                      <span className="text-muted-foreground">{tradeoff}</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Radar Chart */}
        <div className="p-4 bg-white/5 rounded-lg">
          <h4 className="text-sm font-semibold mb-3 text-foreground">综合能力雷达图</h4>
          <div className="flex flex-col items-center">
            <svg
              width={radarSize}
              height={radarSize}
              viewBox={`0 0 ${radarSize} ${radarSize}`}
              className="mb-4"
              role="img"
            >
              <title>综合能力雷达图</title>
              {/* Background circles */}
              {[0.2, 0.4, 0.6, 0.8, 1.0].map((scale, i) => (
                <circle
                  key={i}
                  cx={radarCenter}
                  cy={radarCenter}
                  r={radarRadius * scale}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1"
                  className="text-muted-foreground/30"
                />
              ))}

              {/* Axes */}
              {axes.map((axis, index) => {
                const endPoint = getPoint(index, axis.max, axis.max)
                const labelPoint = getPoint(index, axis.max * 1.2, axis.max)

                return (
                  <g key={index}>
                    <line
                      x1={radarCenter}
                      y1={radarCenter}
                      x2={endPoint.x}
                      y2={endPoint.y}
                      stroke="currentColor"
                      strokeWidth="1"
                      className="text-muted-foreground/30"
                    />
                    <text
                      x={labelPoint.x}
                      y={labelPoint.y}
                      textAnchor="middle"
                      dominantBaseline="middle"
                      className="text-xs font-semibold fill-zinc-300"
                    >
                      {axis.label}
                    </text>
                  </g>
                )
              })}

              {/* Data polygons for each plan */}
              {plans.map((plan, index) => {
                const colors = getPlanColor(index)
                const path = generatePath(plan)

                return (
                  <g key={index}>
                    <path
                      d={path}
                      fill={colors.primary}
                      fillOpacity="0.25"
                      stroke={colors.primary}
                      strokeWidth="3"
                      className="transition-all duration-300 hover:fill-opacity-30"
                    />
                  </g>
                )
              })}

              {/* Data points */}
              {plans.map((plan, planIndex) => {
                const colors = getPlanColor(planIndex)
                const feasibilityScore =
                  plan.feasibility === "high" ? 90 : plan.feasibility === "medium" ? 70 : 50
                const values = [
                  plan.enemyCasualtyRate,
                  plan.efficiencyRatio,
                  plan.costBenefit,
                  100 - plan.ourLossRate,
                  feasibilityScore,
                ]

                return values.map((value, axisIndex) => {
                  const max = axes[axisIndex].max
                  const point = getPoint(axisIndex, value, max)
                  return (
                    <circle
                      key={`${planIndex}-${axisIndex}`}
                      cx={point.x}
                      cy={point.y}
                      r="5"
                      fill={colors.primary}
                      stroke="white"
                      strokeWidth="2"
                      className="transition-all duration-300"
                    />
                  )
                })
              })}
            </svg>

            {/* Legend */}
            <div className="flex gap-6 justify-center flex-wrap">
              {plans.map((plan, index) => {
                const colors = getPlanColor(index)
                return (
                  <div key={index} className="flex items-center gap-2">
                    <div
                      className="w-4 h-4 rounded"
                      style={{ backgroundColor: colors.primary }}
                    />
                    <span className="text-sm font-semibold text-foreground">{plan.planType}</span>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
