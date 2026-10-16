import { BarChart3, FileSearch, FileText, Search } from "lucide-react"
import type { CSSProperties } from "react"

export const BUILTIN_SCENARIOS = [
  {
    icon: FileSearch,
    label: "合同审查",
    prompt: "帮我审查以下合同，找出潜在的法律风险和不合理条款",
  },
  {
    icon: BarChart3,
    label: "数据分析",
    prompt: "帮我分析以下数据，提炼关键洞察并整理成简明结论",
  },
  {
    icon: FileText,
    label: "报告撰写",
    prompt: "帮我撰写一份结构清晰、表达专业的报告初稿",
  },
  {
    icon: Search,
    label: "信息检索",
    prompt: "帮我检索并整理这个主题的关键信息、来源和结论",
  },
] as const

export function scenarioEntranceStyle(index: number): CSSProperties {
  return { animationDelay: `calc(150ms + var(--motion-stagger) * ${index})` }
}

export const HIDDEN_BUILTIN_KEY = "blade.home.hidden-builtin-scenarios"

export function readHiddenBuiltins(): string[] {
  try {
    const raw = window.localStorage.getItem(HIDDEN_BUILTIN_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) return []
    return parsed.filter((label): label is string => typeof label === "string")
  } catch {
    return []
  }
}
