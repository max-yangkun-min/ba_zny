import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Clock,
  Crosshair,
  FileCheck,
  MapPin,
  Radio,
  Search,
  Target,
  Zap,
} from "lucide-react"
import { Fragment, useState } from "react"
import type { CardComponentProps } from "../../../lib/card-registry"
import { cn } from "../../../lib/utils"
import type { F2T2EACard } from "./kill-chain-types"

const getPriorityColor = (priority?: number): string => {
  switch (priority) {
    case 1:
      return "bg-red-600 text-white animate-pulse"
    case 2:
      return "bg-orange-500 text-white"
    case 3:
      return "bg-yellow-500 text-yellow-50"
    case 4:
      return "bg-sky-600 text-white"
    case 5:
      return "bg-zinc-600 text-zinc-200"
    default:
      return "bg-zinc-700 text-zinc-300"
  }
}

const getPhaseIcon = (phase: string) => {
  switch (phase.toLowerCase()) {
    case "find":
      return Search
    case "fix":
      return MapPin
    case "track":
      return Radio
    case "target":
      return Crosshair
    case "engage":
      return Zap
    case "assess":
      return FileCheck
    default:
      return Target
  }
}

type KillChainPhase = F2T2EACard["kill_chain"][keyof F2T2EACard["kill_chain"]]

const getChineseName = (phase: string): string => {
  const names: Record<string, string> = {
    find: "发现",
    fix: "定位",
    track: "跟踪",
    target: "瞄准",
    engage: "打击",
    assess: "评估",
  }
  return names[phase.toLowerCase()] || phase
}

const getEngagementModeName = (mode: string): string => {
  const modes: Record<string, string> = {
    salvo: "齐射打击",
    sequential: "顺序打击",
    saturation: "饱和打击",
  }
  return modes[mode] || mode
}

const formatTime = (time: string): string => {
  if (!time) return "--"
  if (time === "ASAP" || time === "立即") return time

  try {
    const date = new Date(time)
    if (Number.isNaN(date.getTime())) return time
    return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
  } catch {
    return time
  }
}

const renderPhaseDetails = (phaseName: string, phase: KillChainPhase) => {
  const details: React.ReactNode[] = []

  switch (phaseName.toLowerCase()) {
    case "find":
      if ("primary_method" in phase && phase.primary_method) {
        details.push(
          <div key="primary" className="space-y-1">
            <div className="flex items-start gap-2">
              <span className="text-zinc-500">平台:</span>
              <span>{phase.primary_method.platform}</span>
            </div>
            <div className="flex items-start gap-2">
              <span className="text-zinc-500">能力:</span>
              <span>{phase.primary_method.capability}</span>
            </div>
            <div className="flex items-start gap-2">
              <span className="text-zinc-500">覆盖:</span>
              <span>{phase.primary_method.coverage}</span>
            </div>
          </div>,
        )
      }
      if ("estimated_time" in phase && phase.estimated_time) {
        details.push(
          <div key="time" className="flex items-center gap-2">
            <span className="text-zinc-500">预计耗时:</span>
            <span>{phase.estimated_time}分钟</span>
            {"confidence_level" in phase && phase.confidence_level !== undefined && (
              <>
                <span className="text-zinc-400">| 置信度:</span>
                <span>{phase.confidence_level}%</span>
              </>
            )}
          </div>,
        )
      }
      if ("backup_method" in phase && phase.backup_method) {
        details.push(
          <div key="backup" className="flex items-start gap-2">
            <span className="text-zinc-500">备用方案:</span>
            <span>
              {phase.backup_method.platform} ({phase.backup_method.capability})
              {phase.backup_method.trigger_condition && ` - ${phase.backup_method.trigger_condition}`}
            </span>
          </div>,
        )
      }
      break

    case "fix":
      if ("accuracy_requirement" in phase && phase.accuracy_requirement) {
        details.push(
          <div key="accuracy" className="flex items-center gap-2">
            <span className="text-zinc-500">精度要求:</span>
            <span>{phase.accuracy_requirement}</span>
          </div>,
        )
      }
      if ("positioning_method" in phase && phase.positioning_method) {
        details.push(
          <div key="method" className="flex items-start gap-2">
            <span className="text-zinc-500">定位方法:</span>
            <span>
              {phase.positioning_method.primary}
              {phase.positioning_method.secondary && ` / ${phase.positioning_method.secondary}`}
            </span>
          </div>,
        )
      }
      if ("update_frequency" in phase && phase.update_frequency) {
        details.push(
          <div key="freq" className="flex items-center gap-2">
            <span className="text-zinc-500">更新频率:</span>
            <span>{phase.update_frequency}秒</span>
          </div>,
        )
      }
      if ("coordinate_system" in phase && phase.coordinate_system) {
        details.push(
          <div key="coord" className="flex items-center gap-2">
            <span className="text-zinc-500">坐标系统:</span>
            <span>{phase.coordinate_system}</span>
          </div>,
        )
      }
      break

    case "track":
      if ("tracking_platform" in phase && phase.tracking_platform) {
        details.push(
          <div key="platform" className="flex items-center gap-2">
            <span className="text-zinc-500">跟踪平台:</span>
            <span>{phase.tracking_platform}</span>
          </div>,
        )
      }
      if ("tracking_mode" in phase && phase.tracking_mode) {
        details.push(
          <div key="mode" className="flex items-center gap-2">
            <span className="text-zinc-500">跟踪模式:</span>
            <span>{phase.tracking_mode === "continuous" ? "连续跟踪" : "间歇跟踪"}</span>
          </div>,
        )
      }
      if ("handover_procedure" in phase && phase.handover_procedure) {
        details.push(
          <div key="handover" className="flex items-start gap-2">
            <span className="text-zinc-500">交接程序:</span>
            <span>
              {phase.handover_procedure.from_unit} → {phase.handover_procedure.to_unit}
              {phase.handover_procedure.handover_criteria &&
                ` (${phase.handover_procedure.handover_criteria})`}
            </span>
          </div>,
        )
      }
      if ("track_quality_metrics" in phase && phase.track_quality_metrics) {
        details.push(
          <div key="quality" className="flex items-start gap-2">
            <span className="text-zinc-500">质量指标:</span>
            <span>
              更新率{phase.track_quality_metrics.update_rate}Hz | 精度
              {phase.track_quality_metrics.accuracy} | 延迟{phase.track_quality_metrics.latency}秒
            </span>
          </div>,
        )
      }
      break

    case "target":
      if ("engagement_criteria" in phase && phase.engagement_criteria?.length) {
        details.push(
          <div key="criteria" className="space-y-1">
            <span className="text-zinc-500">开火条件:</span>
            <div className="pl-4">
              {phase.engagement_criteria.map((c: string, i: number) => (
                <div key={i} className="flex items-center gap-1">
                  <span className="text-emerald-400">✓</span>
                  <span>{c}</span>
                </div>
              ))}
            </div>
          </div>,
        )
      }
      if ("authorization_level" in phase && phase.authorization_level) {
        details.push(
          <div key="auth" className="flex items-center gap-2">
            <span className="text-zinc-500">授权层级:</span>
            <span>{phase.authorization_level}</span>
          </div>,
        )
      }
      if ("roe_compliance" in phase && phase.roe_compliance) {
        details.push(
          <div key="roe" className="space-y-1">
            <span className="text-zinc-500">ROE合规:</span>
            {phase.roe_compliance.checks?.length > 0 && (
              <div className="pl-4">
                {phase.roe_compliance.checks.map((check: string, i: number) => (
                  <div key={i} className="flex items-center gap-1">
                    <span className={phase.roe_compliance.verified ? "text-emerald-400" : "text-amber-400"}>
                      {phase.roe_compliance.verified ? "✓" : "○"}
                    </span>
                    <span>{check}</span>
                  </div>
                ))}
              </div>
            )}
          </div>,
        )
      }
      if ("targeting_solution" in phase && phase.targeting_solution) {
        details.push(
          <div key="solution" className="flex items-start gap-2">
            <span className="text-zinc-500">瞄准方案:</span>
            <span>
              {phase.targeting_solution.method} ({phase.targeting_solution.accuracy})
              {phase.targeting_solution.computed_at &&
                ` - ${new Date(phase.targeting_solution.computed_at).toLocaleTimeString("zh-CN")}`}
            </span>
          </div>,
        )
      }
      break

    case "engage":
      if ("strike_platform" in phase && phase.strike_platform) {
        details.push(
          <div key="platform" className="flex items-start gap-2">
            <span className="text-zinc-500">执行单位:</span>
            <span>
              {phase.strike_platform.unit} / {phase.strike_platform.callsign}
              {phase.strike_platform.location && ` @ ${phase.strike_platform.location}`}
            </span>
          </div>,
        )
      }
      if ("weapon_selection" in phase && phase.weapon_selection) {
        details.push(
          <div key="weapon" className="flex items-start gap-2">
            <span className="text-zinc-500">武器选择:</span>
            <span>
              {phase.weapon_selection.type} × {phase.weapon_selection.quantity}
              {phase.weapon_selection.fuze_setting && ` (${phase.weapon_selection.fuze_setting})`}
            </span>
          </div>,
        )
      }
      if ("engagement_mode" in phase && phase.engagement_mode) {
        details.push(
          <div key="mode" className="flex items-center gap-2">
            <span className="text-zinc-500">打击方式:</span>
            <span>{getEngagementModeName(phase.engagement_mode)}</span>
          </div>,
        )
      }
      if ("tot" in phase && phase.tot) {
        details.push(
          <div key="tot" className="flex items-center gap-2">
            <span className="text-zinc-500">目标时间:</span>
            <span>{formatTime(phase.tot)}</span>
          </div>,
        )
      }
      if ("execution_window" in phase && phase.execution_window) {
        details.push(
          <div key="window" className="flex items-start gap-2">
            <span className="text-zinc-500">执行窗口:</span>
            <span>
              {formatTime(phase.execution_window.start)} - {formatTime(phase.execution_window.end)}
            </span>
          </div>,
        )
      }
      break

    case "assess":
      if ("bda_methods" in phase && phase.bda_methods) {
        details.push(
          <div key="methods" className="flex items-start gap-2">
            <span className="text-zinc-500">BDA方法:</span>
            <span>
              {phase.bda_methods.primary}
              {phase.bda_methods.secondary?.length > 0 &&
                ` + ${phase.bda_methods.secondary.join(" + ")}`}
            </span>
          </div>,
        )
      }
      if ("assessment_timeline" in phase && phase.assessment_timeline) {
        details.push(
          <div key="timeline" className="flex items-center gap-2">
            <span className="text-zinc-500">评估时限:</span>
            <span>
              初步{phase.assessment_timeline.initial}分钟 | 详细{phase.assessment_timeline.detailed}
              小时
            </span>
          </div>,
        )
      }
      if ("success_indicators" in phase && phase.success_indicators?.length) {
        details.push(
          <div key="indicators" className="flex items-start gap-2">
            <span className="text-zinc-500">成功指标:</span>
            <span>{phase.success_indicators.join(" | ")}</span>
          </div>,
        )
      }
      if ("damage_categories" in phase && phase.damage_categories) {
        details.push(
          <div key="damage" className="flex items-start gap-2">
            <span className="text-zinc-500">毁伤分类:</span>
            <span>物理毁伤 | 功能毁伤 | 系统毁伤</span>
          </div>,
        )
      }
      break
  }

  return details.length > 0 ? details : <div className="text-zinc-500">暂无规划信息</div>
}

type Risk = {
  category: "operational" | "technical" | "political" | "environmental"
  description: string
  probability: "high" | "medium" | "low"
  impact: "high" | "medium" | "low"
  mitigation: string
}

function RiskMatrix({ risks = [] }: { risks?: Risk[] }) {
  const matrix = [
    ["低", "中", "高"],
    ["低", "低", "中"],
    ["低", "低", "低"],
  ]

  const getRiskPosition = (risk: Risk) => {
    const probMap: Record<"high" | "medium" | "low", number> = { high: 2, medium: 1, low: 0 }
    const impactMap: Record<"high" | "medium" | "low", number> = { high: 0, medium: 1, low: 2 }
    return { x: probMap[risk.probability] || 0, y: impactMap[risk.impact] || 2 }
  }

  const riskPositions = risks.map((r, i) => ({ ...getRiskPosition(r), id: i + 1 }))

  const getCellColor = (cell: string) => {
    switch (cell) {
      case "高":
        return "bg-orange-600 text-white"
      case "中":
        return "bg-yellow-600 text-white"
      case "低":
        return "bg-emerald-600 text-white"
      default:
        return "bg-zinc-700"
    }
  }

  return (
    <div className="flex gap-4">
      <div className="flex flex-col">
        <div className="text-xs text-zinc-500 mb-1">影响</div>
        <div className="grid grid-cols-3 gap-1">
          {matrix.map((row, y) => (
            <Fragment key={y}>
              {row.map((cell, x) => (
                <div
                  key={`${x}-${y}`}
                  className={cn(
                    "relative w-8 h-8 flex items-center justify-center text-xs font-semibold rounded",
                    getCellColor(cell),
                  )}
                >
                  {cell}
                  {riskPositions
                    .filter((p) => p.x === x && p.y === y)
                    .map((p) => (
                      <div key={p.id} className="absolute inset-0 flex items-center justify-center">
                        <span className="text-xs font-bold text-zinc-100 bg-zinc-900/80 rounded-full w-4 h-4 flex items-center justify-center">
                          {p.id}
                        </span>
                      </div>
                    ))}
                </div>
              ))}
            </Fragment>
          ))}
        </div>
        <div className="text-xs text-zinc-500 mt-1 text-center">概率 →</div>
      </div>

      <div className="flex-1 space-y-1">
        {risks.map((risk, i) => (
          <div key={i} className="text-xs">
            <span className="font-medium">{i + 1}.</span> {risk.description}
          </div>
        ))}
      </div>
    </div>
  )
}

function KillChainPhaseCard({
  name,
  phase,
  expanded,
  onToggle,
}: {
  name: string
  phase: KillChainPhase
  expanded: boolean
  onToggle: () => void
}) {
  const Icon = getPhaseIcon(name)

  return (
    <div className="border border-white/10 rounded-lg p-3 mb-2 bg-white/5">
      <button type="button" className="flex w-full items-center justify-between cursor-pointer" onClick={onToggle}>
        <div className="flex items-center gap-3">
          {expanded ? (
            <ChevronDown className="w-4 h-4" />
          ) : (
            <ChevronRight className="w-4 h-4" />
          )}
          <Icon className="w-5 h-5 text-zinc-400" />
          <span className="font-medium capitalize">
            {name.toUpperCase()} ({getChineseName(name)})
          </span>
        </div>
      </button>

      {expanded && (
        <div className="mt-3 pl-10 text-sm space-y-2">{renderPhaseDetails(name, phase)}</div>
      )}
    </div>
  )
}

export function KillChainCard({ card }: CardComponentProps) {
  const payload = card.payload as F2T2EACard | undefined
  const [expandedPhases, setExpandedPhases] = useState<Set<string>>(new Set())
  const [showRestrike, setShowRestrike] = useState(false)
  const [showRisk, setShowRisk] = useState(false)

  if (!payload?.kill_chain) {
    return (
      <div className="border border-red-500/50 rounded-md p-4 bg-red-500/10">
        <p className="text-red-400 text-sm">杀伤链卡片数据格式错误：缺少必要的 kill_chain 数据</p>
      </div>
    )
  }

  const togglePhase = (phase: string) => {
    setExpandedPhases((prev) => {
      const next = new Set(prev)
      if (next.has(phase)) {
        next.delete(phase)
      } else {
        next.add(phase)
      }
      return next
    })
  }

  return (
    <div className="border border-white/10 rounded-lg shadow-lg bg-white/5">
      {/* 头部区域 */}
      <div
        className={cn(
          "p-4 border-b border-white/10 flex items-center justify-between",
          payload.metadata?.priority === 1 && "bg-red-500/5",
        )}
      >
        <div className="flex items-center gap-3">
          <Target className="w-6 h-6 text-zinc-200" />
          <div>
            <h3 className="font-bold text-lg flex items-center gap-2 text-zinc-100">
              {payload.metadata?.target_id || "TGT-UNKNOWN"}
              <span className="text-zinc-600">|</span>
              {payload.metadata?.target_name || card.title || "未知目标"}
            </h3>
            <div className="flex items-center gap-2 mt-1">
              {payload.metadata?.target_type && (
                <span
                  className={cn(
                    "px-2 py-0.5 rounded text-xs",
                    payload.metadata.target_type === "fixed"
                      ? "bg-zinc-700 text-zinc-300"
                      : payload.metadata.target_type === "mobile"
                        ? "bg-sky-500/20 text-sky-400"
                        : "bg-amber-500/20 text-amber-400",
                  )}
                >
                  {payload.metadata.target_type === "fixed"
                    ? "固定目标"
                    : payload.metadata.target_type === "mobile"
                      ? "移动目标"
                      : "时敏目标"}
                </span>
              )}
              {payload.metadata?.priority && (
                <span
                  className={cn(
                    "px-2 py-0.5 rounded text-xs font-bold",
                    getPriorityColor(payload.metadata.priority),
                  )}
                >
                  P{payload.metadata.priority}
                </span>
              )}
              {payload.metadata?.classification && (
                <span className="px-2 py-0.5 bg-zinc-200 text-zinc-900 rounded text-xs">
                  {payload.metadata.classification}
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="text-right">
          {payload.metadata?.created_at && (
            <div className="text-xs text-zinc-500">
              <Clock className="w-3 h-3 inline mr-1" />
              创建: {new Date(payload.metadata.created_at).toLocaleString("zh-CN")}
            </div>
          )}
          {payload.metadata?.updated_at && (
            <div className="text-xs text-zinc-500">
              更新: {new Date(payload.metadata.updated_at).toLocaleString("zh-CN")}
            </div>
          )}
        </div>
      </div>

      {/* F2T2EA 杀伤链规划区域 */}
      <div className="p-4">
        <div className="flex items-center justify-between mb-4">
          <h4 className="font-semibold text-base text-zinc-200">F2T2EA 杀伤链规划</h4>
        </div>

        <div className="space-y-2">
          {Object.entries(payload.kill_chain).map(([name, phase]) => (
            <KillChainPhaseCard
              key={name}
              name={name}
              phase={phase}
              expanded={expandedPhases.has(name)}
              onToggle={() => togglePhase(name)}
            />
          ))}
        </div>
      </div>

      {/* 再攻击计划 */}
      {payload.restrike_plan && (
        <div className="border-t border-white/10 p-4">
          <button
            type="button"
            className="flex w-full items-center justify-between cursor-pointer"
            onClick={() => setShowRestrike(!showRestrike)}
          >
            <h4 className="font-semibold text-base flex items-center gap-2 text-zinc-200">
              <Zap className="w-4 h-4" />
              再攻击计划
            </h4>
            {showRestrike ? (
              <ChevronDown className="w-4 h-4" />
            ) : (
              <ChevronRight className="w-4 h-4" />
            )}
          </button>

          {showRestrike && (
            <div className="mt-3 space-y-3 text-sm">
              {payload.restrike_plan.trigger_conditions && (
                <div>
                  <span className="font-medium text-zinc-500">触发条件:</span>
                  <ul className="mt-1 ml-4 list-disc">
                    {payload.restrike_plan.trigger_conditions.map((c, i) => (
                      <li key={i}>{c}</li>
                    ))}
                  </ul>
                </div>
              )}

              {payload.restrike_plan.reserved_resources && (
                <div>
                  <span className="font-medium text-zinc-500">预留资源:</span>
                  <div className="mt-1 ml-4">
                    <div>平台: {payload.restrike_plan.reserved_resources.platform}</div>
                    {payload.restrike_plan.reserved_resources.weapons.map((w, i) => (
                      <div key={i}>
                        武器: {w.type} × {w.quantity}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {payload.restrike_plan.execution_method && (
                <div>
                  <span className="font-medium text-zinc-500">执行方式:</span>
                  <span className="ml-2">{payload.restrike_plan.execution_method}</span>
                </div>
              )}

              {payload.restrike_plan.decision_authority && (
                <div>
                  <span className="font-medium text-zinc-500">决策权限:</span>
                  <span className="ml-2">{payload.restrike_plan.decision_authority}</span>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 风险管理 */}
      {payload.risk_management && (
        <div className="border-t border-white/10 p-4">
          <button
            type="button"
            className="flex w-full items-center justify-between cursor-pointer"
            onClick={() => setShowRisk(!showRisk)}
          >
            <h4 className="font-semibold text-base flex items-center gap-2 text-zinc-200">
              <AlertTriangle className="w-4 h-4 text-amber-400" />
              风险与限制
            </h4>
            {showRisk ? (
              <ChevronDown className="w-4 h-4" />
            ) : (
              <ChevronRight className="w-4 h-4" />
            )}
          </button>

          {showRisk && (
            <div className="mt-3 space-y-3 text-sm">
              {payload.risk_management.identified_risks &&
                payload.risk_management.identified_risks.length > 0 && (
                  <div>
                    <span className="font-medium text-zinc-500">风险评估矩阵:</span>
                    <div className="mt-2">
                      <RiskMatrix risks={payload.risk_management.identified_risks} />
                    </div>
                  </div>
                )}

              {payload.risk_management.constraints && (
                <div>
                  <span className="font-medium text-zinc-500">限制条件:</span>
                  <ul className="mt-1 ml-4 list-disc">
                    {payload.risk_management.constraints.weather_limits && (
                      <li>天气: {payload.risk_management.constraints.weather_limits}</li>
                    )}
                    {payload.risk_management.constraints.roe_restrictions?.map((r, i) => (
                      <li key={i}>ROE: {r}</li>
                    ))}
                    {payload.risk_management.constraints.time_constraints && (
                      <li>时间: {payload.risk_management.constraints.time_constraints}</li>
                    )}
                    {payload.risk_management.constraints.resource_limitations?.map((r, i) => (
                      <li key={i}>资源: {r}</li>
                    ))}
                  </ul>
                </div>
              )}

              {payload.risk_management.contingency_plans &&
                payload.risk_management.contingency_plans.length > 0 && (
                  <div>
                    <span className="font-medium text-zinc-500">应急预案:</span>
                    <div className="mt-1 ml-4">
                      {payload.risk_management.contingency_plans.map((plan, i) => (
                        <div key={i} className="mb-1">
                          <strong>{plan.scenario}:</strong> {plan.response}
                          {plan.trigger && ` (触发: ${plan.trigger})`}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
            </div>
          )}
        </div>
      )}

      {/* 底部操作区 */}
      <div className="border-t border-white/10 p-3 flex items-center justify-center gap-3 text-sm">
        <button type="button" className="text-sky-400 hover:text-sky-300">
          [规划详情]
        </button>
        <button type="button" className="text-sky-400 hover:text-sky-300">
          [导出计划]
        </button>
        <button type="button" className="text-sky-400 hover:text-sky-300">
          [修改方案]
        </button>
        <button type="button" className="text-sky-400 hover:text-sky-300">
          [提交审批]
        </button>
      </div>
    </div>
  )
}
