import type { MessageContent, MessageContentPart } from "@blade-hq/agent-kit/react"
import type { ReactNode } from "react"
import yaml from "js-yaml"

export type ResourceCategoryKey = "database" | "knowledge" | "tools" | "agent" | "env"

export type ResourceItem = {
  id: string
  name: string
  description?: string
  tags?: string[]
  config?: Record<string, unknown>
  [key: string]: unknown
}

export type ResourceCategoryConfig = {
  key: ResourceCategoryKey
  icon: ReactNode
  label: string
  colorClass: string
  items: ResourceItem[]
  apiType: string
}

export type SkillInfoResources = {
  datasource: Array<{ id: string; name?: string; [key: string]: unknown }>
  knowledge: Array<{ id: string; name?: string; [key: string]: unknown }>
  tools: Array<{ id: string; name?: string; [key: string]: unknown }>
  agent: Array<{ id: string; name?: string; [key: string]: unknown }>
}

export function buildResourceAddedKey(resourceType: string, resourceId: string) {
  return `${resourceType}::${resourceId}`
}

export function buildResourceConfigPayload(item: ResourceItem): Record<string, unknown> {
  if (item.config && Object.keys(item.config).length > 0) {
    return item.config
  }

  const excludedKeys = new Set([
    "id",
    "name",
    "description",
    "tags",
    "config",
    "type",
    "subtype",
  ])

  return Object.fromEntries(
    Object.entries(item).filter(([key, value]) => {
      if (excludedKeys.has(key)) return false
      if (value === undefined || value === null) return false
      if (typeof value === "string" && value.trim().length === 0) return false
      return true
    }),
  )
}

export function appendDiffText(content: MessageContent, diffText: string): MessageContent {
  if (!diffText) {
    return content
  }

  if (typeof content === "string") {
    return content ? `${content}\n\n${diffText}` : diffText
  }

  const parts: MessageContentPart[] = [...content]
  let lastTextIndex = -1

  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (parts[index]?.type === "text") {
      lastTextIndex = index
      break
    }
  }

  if (lastTextIndex >= 0) {
    const lastTextPart = parts[lastTextIndex]
    if (lastTextPart?.type === "text") {
      parts[lastTextIndex] = {
        ...lastTextPart,
        text: `${lastTextPart.text}\n\n${diffText}`,
      }
    }
    return parts
  }

  parts.push({
    type: "text",
    text: diffText,
  })
  return parts
}

export function getResourceConfigPreview(item: ResourceItem): Record<string, unknown> {
  if (item.config && typeof item.config === "object" && Object.keys(item.config).length > 0) {
    return item.config
  }

  const excludedKeys = new Set([
    "id",
    "name",
    "description",
    "tags",
    "config",
    "type",
    "subtype",
  ])

  const fallbackEntries = Object.entries(item).filter(([key, value]) => {
    if (excludedKeys.has(key)) return false
    if (value === undefined || value === null) return false
    if (typeof value === "string" && value.trim().length === 0) return false
    return true
  })

  return Object.fromEntries(fallbackEntries)
}

export function resolveDialogBadgeClass(colorClass: string): string {
  if (colorClass.includes("blue")) return "bg-blue-500"
  if (colorClass.includes("green")) return "bg-green-500"
  if (colorClass.includes("orange")) return "bg-orange-500"
  if (colorClass.includes("violet")) return "bg-violet-500"
  if (colorClass.includes("yellow")) return "bg-yellow-500"
  return "bg-[hsl(var(--studio-primary))]"
}

export const RESOURCE_TYPE_LABELS: Record<string, string> = {
  datasource: "数据源",
  tools: "工具",
  knowledge: "知识库",
  agent: "智能体",
}

/**
 * SKILL.md frontmatter 解析结果。
 *
 * 之前前端用正则 `^description:\s*["']?([^"'\n]+?)["']?\s*$/m` 抽 description，
 * 遇到 `description: >-` block scalar 语法时只能匹配到 `>-`，导致前端展示变成 `>-`。
 * 现在统一用 js-yaml 解析，能正确处理单行 / 双引号 / `>-` block scalar / 多行缩进等。
 */
export type SkillFrontmatter = {
  name: string
  description: string
  summary: string
}

/**
 * 从 SKILL.md 全文里抠出 frontmatter 块（--- ... ---），用 js-yaml 安全解析。
 *
 * 行为约定：
 * - frontmatter 必须用 `---` 包裹（与之前一致）
 * - 缺 `---` 或解析失败时返回空字段，不抛异常
 * - description / name / summary 缺失时返回空字符串，不返回 undefined
 */
export function parseSkillFrontmatter(rawMarkdown: string | null | undefined): SkillFrontmatter {
  const empty: SkillFrontmatter = { name: "", description: "", summary: "" }
  if (!rawMarkdown) return empty

  // 宽松匹配 frontmatter：必须有开始 `---` 行 + 结束 `---` 行
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(rawMarkdown)
  if (!match) return empty

  let parsed: unknown
  try {
    parsed = yaml.load(match[1])
  } catch {
    return empty
  }
  if (!parsed || typeof parsed !== "object") return empty
  const fm = parsed as Record<string, unknown>

  const strip = (v: unknown): string => {
    if (typeof v !== "string") return ""
    return v.replace(/\s+/g, " ").trim()
  }
  return {
    name: strip(fm.name),
    description: strip(fm.description),
    summary: strip(fm.summary),
  }
}
