import { appDevTemplatesApi } from "@/agent"
import { BarChart3, CalendarClock, ClipboardCheck, Users } from "lucide-react"

/** 能力中心模板在软件工厂里的展示形状：列表卡片、详情页、首页模板区共用。 */
export interface FactoryTemplate {
  id: string
  slug: string
  badge: string
  title: string
  catLabel: string
  stack: string
  stackItems: string[]
  fit: string
  fitItems: string[]
  tags: string[]
  tagline: string
  descLead: string
  descBody: string
  included: string[]
  coverUrl?: string
  difficulty?: string | null
  estimatedMinutes?: number | null
}


type HubTemplateSummary = Awaited<ReturnType<typeof appDevTemplatesApi.list>>["items"][number]

function firstTextChar(text: string, fallback = "模") {
  return Array.from(text.trim())[0] ?? fallback
}

export function hubTemplateToFactoryTemplate(template: HubTemplateSummary): FactoryTemplate {
  const stackItems = template.meta.stack.filter(Boolean)
  const fitItems = template.meta.fit.filter(Boolean)
  const tags = template.meta.tags.filter(Boolean)
  const stack = stackItems.length > 0 ? stackItems.join(" + ") : template.category.label
  const fit = fitItems.length > 0 ? fitItems.slice(0, 3).join(" / ") : template.category.label
  const tagline = template.summary || template.title
  const included = [
    ...stackItems.slice(0, 4),
    ...fitItems.slice(0, 3),
    ...tags.slice(0, 3),
  ].filter(Boolean)
  return {
    id: template.id,
    slug: template.slug,
    badge: template.badge?.text || firstTextChar(template.title),
    title: template.title,
    catLabel: template.category.label,
    stack,
    stackItems,
    fit,
    fitItems,
    tags,
    tagline,
    descLead: tagline,
    descBody: tagline,
    included: included.length > 0 ? Array.from(new Set(included)) : ["模板代码", "项目说明", "初始化资料"],
    coverUrl: template.cover ? appDevTemplatesApi.getMediaUrl(template.id, template.cover) : undefined,
    difficulty: template.meta.difficulty,
    estimatedMinutes: template.meta.estimated_minutes,
  }
}


const DIFFICULTY_LABELS: Record<string, string> = {
  easy: "简单",
  medium: "中等",
  advanced: "进阶",
}

const CAPABILITY_LABELS: Record<string, string> = {
  agent_workflow: "智能体流程",
  rule_validation: "规则校验",
  schedule_optimization: "排班优化",
  step_trace: "过程留痕",
  report_export: "报告导出",
  dashboard: "数据看板",
  data_source: "数据接入",
}

export function difficultyLabel(value?: string | null) {
  if (!value) return ""
  return DIFFICULTY_LABELS[value] ?? value
}

export function formatMinutes(minutes?: number | null) {
  return minutes ? `约 ${minutes} 分钟` : ""
}

export function capabilityLabel(value: string) {
  return CAPABILITY_LABELS[value] ?? value.replaceAll("_", " ")
}

export function compactText(items: Array<string | undefined | null>, fallback = "模板") {
  const value = items.find((item) => item?.trim())
  return value?.trim() ?? fallback
}


// 图标绑在提示词上，不按下标轮询——4 个提示词轮 3 个图标，最后一个必然和第一个撞。
export const TEMPLATE_PROMPT_CHIPS = [
  { label: "值班排班系统", icon: CalendarClock },
  { label: "巡检工单", icon: ClipboardCheck },
  { label: "客户管理 CRM", icon: Users },
  { label: "数据看板", icon: BarChart3 },
]
