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

/** 首页场景卡片逐个错开出现的进场延迟，配合 app.css 的 `.home-scenario-in`（design.html 2.2 节）。 */
export function scenarioEntranceStyle(index: number): CSSProperties {
  return { animationDelay: `calc(150ms + var(--motion-stagger) * ${index})` }
}

/**
 * 用户自己收起来的内置场景，只存本机（localStorage）。
 *
 * 内置场景是代码里的常量，不该被用户改到服务端——那是所有人的默认值。用户想眼不见
 * 为净的只是自己这一份列表，所以按「标签」记在本地，过滤渲染即可；下方给一条
 * 「恢复默认场景」，否则收起来就再也找不回来。
 */
export const HIDDEN_BUILTIN_KEY = "blade.home.hidden-builtin-scenarios"

export function readHiddenBuiltins(): string[] {
  try {
    const raw = window.localStorage.getItem(HIDDEN_BUILTIN_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) return []
    return parsed.filter((label): label is string => typeof label === "string")
  } catch {
    // 读到坏数据就当没收起来过：这里没有值得打断用户的失败。
    return []
  }
}
