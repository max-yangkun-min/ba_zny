import { apiFetchText, MarkdownContent, skillDisplayName } from "@blade-hq/agent-kit/react"
import { apiFetch } from "@blade-hq/agent-kit/react"
import { parseSkillFrontmatter } from "./solution-utils"
import { useQuery } from "@tanstack/react-query"
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
  FileText,
  Info,
  Loader2,
  Mail,
  MessageSquare,
  Send,
  Settings,
  Target,
  Wrench,
} from "lucide-react"
import { useState } from "react"
import { SolutionMermaidDiagram } from "./SolutionMermaidDiagram"
import type { ResourceBase } from "@blade-hq/agent-kit/react"

// ===== Types =====

interface ToolParameter {
  title?: string
  type: string
  description?: string
}

interface ToolBySkill {
  name: string
  description: string
  parameters: {
    type: string
    properties: Record<string, ToolParameter>
    required?: string[]
  }
}

interface SkillInfo {
  skill_id: string | null
  display_name?: string | null
  description: string | null
  resources: {
    datasource: ResourceItem[]
    knowledge: ResourceItem[]
    tools: ResourceItem[]
    agent: ResourceItem[]
  }
  tools_by_skill?: ToolBySkill[]
}

interface ResourceItem {
  id: string
  name?: string
  type?: string
  subtype?: string
  _filename?: string
  [key: string]: unknown
}

interface SubSection {
  title: string
  content: string[]
}

interface SkillSection {
  title: string
  content: string[]
  subsections: SubSection[]
  rawContent: string
}

type SectionCategory = "purpose" | "steps" | "warnings" | "prerequisites" | "tools" | "generic"

// ===== Section categorization =====

const SECTION_KEYWORDS: Record<SectionCategory, string[]> = {
  purpose: ["目的", "目标", "简介", "概述", "介绍", "说明", "何时使用"],
  steps: ["步骤", "流程", "执行", "操作", "过程", "方法"],
  warnings: ["警告", "注意", "警告项", "注意事项", "提示", "重要"],
  prerequisites: ["前置条件", "前提", "条件", "依赖", "要求", "准备", "产物规范"],
  tools: ["工具", "使用工具", "可用工具", "工具集"],
  generic: [],
}

const SECTION_STYLES: Record<SectionCategory, { icon: typeof Target; cssVar: string }> = {
  purpose: { icon: Target, cssVar: "var(--section-purpose, 271 81% 60%)" },
  steps: { icon: CheckCircle2, cssVar: "var(--section-steps, 160 84% 39%)" },
  warnings: { icon: AlertTriangle, cssVar: "var(--section-warning, 24 95% 53%)" },
  prerequisites: { icon: FileText, cssVar: "var(--section-prerequisites, 217 91% 60%)" },
  tools: { icon: Wrench, cssVar: "var(--section-tools, 187 85% 53%)" },
  generic: { icon: Info, cssVar: "var(--section-generic, 0 0% 50%)" },
}

function categorizeSection(title: string): SectionCategory {
  const normalizedTitle = title.trim()
  for (const [category, keywords] of Object.entries(SECTION_KEYWORDS)) {
    if (category === "generic") continue
    for (const keyword of keywords) {
      if (normalizedTitle.includes(keyword)) return category as SectionCategory
    }
  }
  return "generic"
}

// ===== Frontmatter helpers =====

// 复用 ./solution-utils 里的 parseSkillFrontmatter（用 js-yaml 安全解析）
// 这里只保留 alias，避免文件内其它地方还要改签名
type FrontmatterSummary = { name: string; description: string }
const parseSkillFrontmatterSummary = (raw: string): FrontmatterSummary => {
  const fm = parseSkillFrontmatter(raw)
  return { name: fm.name, description: fm.description }
}

// ===== Markdown parser =====

function parseSkillMarkdown(rawContent: string): {
  name: string
  description: string
  sections: SkillSection[]
} {
  const result = { name: "", description: "", sections: [] as SkillSection[] }
  let content = rawContent

  // 先用 js-yaml 安全解析 frontmatter，再从去掉 frontmatter 的部分切 sections
  if (rawContent.startsWith("---")) {
    const endIndex = rawContent.indexOf("---", 3)
    if (endIndex !== -1) {
      const yamlContent = rawContent.slice(3, endIndex)
      const fm = parseSkillFrontmatterSummary(yamlContent)
      result.name = fm.name
      result.description = fm.description
      content = rawContent.slice(endIndex + 3)
    }
  }

  const sectionRegex = /^##\s+(.+)$/gm
  const sectionMatches: Array<{ title: string; start: number; end: number }> = []
  for (const match of content.matchAll(sectionRegex)) {
    sectionMatches.push({ title: match[1], start: match.index!, end: match.index! + match[0].length })
  }

  sectionMatches.forEach((m, i) => {
    const nextStart = i < sectionMatches.length - 1 ? sectionMatches[i + 1].start : content.length
    const sectionContent = content.slice(m.end, nextStart).trim()
    const subsectionRegex = /^###\s+(.+)$/gm
    const subMatches: Array<{ title: string; start: number; end: number }> = []
    for (const subMatch of sectionContent.matchAll(subsectionRegex)) {
      subMatches.push({ title: subMatch[1], start: subMatch.index!, end: subMatch.index! + subMatch[0].length })
    }

    const subsections: SubSection[] = []
    let mainContent: string[] = []

    if (subMatches.length > 0) {
      const beforeFirst = sectionContent.slice(0, subMatches[0].start).trim()
      mainContent = beforeFirst ? beforeFirst.split("\n").map((l) => l.trim()).filter((l) => l.length > 0) : []
      subMatches.forEach((sub, j) => {
        const subNext = j < subMatches.length - 1 ? subMatches[j + 1].start : sectionContent.length
        const subContent = sectionContent.slice(sub.end, subNext).trim()
        subsections.push({ title: sub.title, content: subContent.split("\n").map((l) => l.trim()).filter((l) => l.length > 0) })
      })
    } else {
      mainContent = sectionContent.split("\n").map((l) => l.trim()).filter((l) => l.length > 0)
    }

    result.sections.push({ title: m.title, content: mainContent, subsections, rawContent: sectionContent })
  })

  return result
}

// ===== Resource helpers =====

function getResourceIcon(item: ResourceItem) {
  const filename = item._filename || ""
  const subtype = item.subtype || ""
  if (filename.includes("email") || subtype.includes("email") || subtype.includes("imap")) return <Mail size={16} />
  if (filename.includes("db") || subtype.includes("db") || subtype.includes("mysql") || subtype.includes("postgres")) return <Database size={16} />
  if (filename.includes("mcp") || subtype.includes("mcp")) return <Wrench size={16} />
  if (filename.includes("http") || subtype.includes("http")) return <Send size={16} />
  if (filename.includes("dify") || subtype.includes("dify")) return <MessageSquare size={16} />
  return <Settings size={16} />
}

function getResourceName(item: ResourceItem) {
  if (item.name) return item.name
  if (item.id) return item.id
  const filename = item._filename || ""
  const match = filename.match(/____(.+)\.json$/)
  return match ? match[1] : filename.replace(".json", "")
}

// ===== Rendering helpers =====

function InlineMarkdown({ text }: { text: string }) {
  return (
    <MarkdownContent className="inline" components={{
      p: ({ children }) => <>{children}</>,
      strong: ({ children }) => <strong className="font-semibold text-[hsl(var(--foreground))]">{children}</strong>,
    }}>
      {text}
    </MarkdownContent>
  )
}

function ContentLines({ lines, category }: { lines: string[]; category: SectionCategory }) {
  if (lines.length === 0) return null
  const hasListItems = lines.some((l) => /^[-*]\s/.test(l))
  const hasNumberedItems = lines.some((l) => /^\d+\.\s/.test(l))

  if (category === "warnings" || category === "prerequisites") {
    const items = hasListItems ? lines.filter((l) => /^[-*]\s/.test(l)) : hasNumberedItems ? lines.filter((l) => /^\d+\.\s/.test(l)) : lines
    return (
      <div className="space-y-1.5">
        {items.map((line, i) => {
          const text = line.replace(/^[-*\d.]\s*/, "").trim()
          return (
            <div key={i} className="flex items-start gap-2 text-xs">
              <span className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${text.includes("不") || text.includes("禁止") ? "bg-orange-500" : "bg-emerald-500"}`} />
              <span className="text-[hsl(var(--muted-foreground))]"><InlineMarkdown text={text} /></span>
            </div>
          )
        })}
      </div>
    )
  }

  if (hasListItems || hasNumberedItems) {
    const items = lines.filter((l) => /^[-*\d.]\s/.test(l))
    return (
      <div className="space-y-1.5">
        {items.map((line, i) => (
          <div key={i} className="flex items-start gap-2 text-xs">
            <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-[hsl(var(--muted-foreground))/0.4]" />
            <span className="text-[hsl(var(--muted-foreground))]"><InlineMarkdown text={line.replace(/^[-*\d.]\s*/, "").trim()} /></span>
          </div>
        ))}
      </div>
    )
  }

  return <p className="text-xs leading-relaxed text-[hsl(var(--muted-foreground))]"><InlineMarkdown text={lines.join(" ")} /></p>
}

function SectionContent({ section, category }: { section: SkillSection; category: SectionCategory }) {
  const { content, subsections, rawContent } = section

  if (/^```mermaid\s*$/m.test(rawContent)) {
    const parts = rawContent.split(/```mermaid\s*\n([\s\S]*?)```/)
    return (
      <div className="space-y-2">
        {parts.map((part, i) =>
          i % 2 === 1 ? <SolutionMermaidDiagram key={i} code={part.trim()} /> : part.trim() ? <ContentLines key={i} lines={part.trim().split("\n")} category={category} /> : null,
        )}
      </div>
    )
  }

  if (subsections.length > 0) {
    if (category === "steps") {
      return (
        <div className="space-y-3">
          {content.length > 0 && <ContentLines lines={content} category={category} />}
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full bg-purple-500/30 px-3 py-1 text-xs text-purple-300">开始</span>
            {subsections.map((sub, i) => {
              let name = sub.title
              const ci = Math.max(name.indexOf("："), name.indexOf(":"))
              if (ci > 0) name = name.slice(ci + 1).trim()
              if (name.length > 10) name = `${name.slice(0, 10)}...`
              return (
                <div key={i} className="flex items-center gap-2">
                  <ChevronRight size={14} className="text-[hsl(var(--muted-foreground))/0.6]" />
                  <span className="rounded-md border border-blue-500/50 bg-blue-500/10 px-2 py-1 text-xs text-blue-300" title={sub.title}>{name}</span>
                </div>
              )
            })}
            <ChevronRight size={14} className="text-[hsl(var(--muted-foreground))/0.6]" />
            <span className="rounded-full bg-emerald-500/30 px-3 py-1 text-xs text-emerald-300">完成</span>
          </div>
        </div>
      )
    }

    if (category === "tools") {
      return (
        <div className="space-y-3">
          {content.length > 0 && <ContentLines lines={content} category={category} />}
          <div className="grid gap-2">
            {subsections.map((sub, i) => (
              <div key={i} className="rounded-md border border-cyan-500/30 bg-cyan-500/5 p-2">
                <div className="mb-1 flex items-center gap-1.5">
                  <Wrench size={12} className="text-cyan-400" />
                  <span className="text-xs font-medium text-cyan-300 font-mono">{sub.title}</span>
                </div>
                {sub.content.length > 0 && <p className="pl-4 text-xs text-[hsl(var(--muted-foreground))]">{sub.content.join(" ").slice(0, 100)}</p>}
              </div>
            ))}
          </div>
        </div>
      )
    }

    return (
      <div className="space-y-3">
        {content.length > 0 && <ContentLines lines={content} category={category} />}
        {subsections.map((sub, i) => (
          <div key={i} className="border-l-2 border-[hsl(var(--border))] pl-3">
            <h4 className="mb-1 text-xs font-medium text-[hsl(var(--foreground))]">{sub.title}</h4>
            <ContentLines lines={sub.content} category="generic" />
          </div>
        ))}
      </div>
    )
  }

  // No subsections
  const hasListItems = content.some((l) => /^[-*]\s/.test(l))
  const hasNumberedItems = content.some((l) => /^\d+\.\s/.test(l))

  if (category === "steps" && hasNumberedItems) {
    const items = content.filter((l) => /^\d+\.\s/.test(l))
    return (
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded-full bg-purple-500/30 px-3 py-1 text-xs text-purple-300">开始</span>
        {items.map((line, i) => {
          let name = line.replace(/^\d+\.\s*/, "").replace(/\*\*/g, "").trim()
          const ci = Math.max(name.indexOf("："), name.indexOf(":"))
          name = ci > 0 ? name.slice(0, ci) : name.slice(0, 12)
          if (name.length > 10) name = `${name.slice(0, 10)}...`
          return (
            <div key={i} className="flex items-center gap-2">
              <ChevronRight size={14} className="text-[hsl(var(--muted-foreground))/0.6]" />
              <span className="rounded-md border border-blue-500/50 bg-blue-500/10 px-2 py-1 text-xs text-blue-300">{name}</span>
            </div>
          )
        })}
        <ChevronRight size={14} className="text-[hsl(var(--muted-foreground))/0.6]" />
        <span className="rounded-full bg-emerald-500/30 px-3 py-1 text-xs text-emerald-300">完成</span>
      </div>
    )
  }

  if (category === "tools") {
    const items = hasListItems ? content.filter((l) => /^[-*]\s/.test(l)) : hasNumberedItems ? content.filter((l) => /^\d+\.\s/.test(l)) : content
    return (
      <div className="flex flex-wrap gap-2">
        {items.map((line, i) => {
          const text = line.replace(/^[-*\d.]\s*/, "").replace(/\*\*/g, "").trim()
          const name = text.includes(":") ? text.split(":")[0].trim() : text.includes("：") ? text.split("：")[0].trim() : text
          return (
            <span key={i} className="flex items-center gap-1.5 rounded-md border border-cyan-500/30 bg-cyan-500/10 px-2 py-1 text-xs text-cyan-300">
              <Wrench size={12} />
              {name}
            </span>
          )
        })}
      </div>
    )
  }

  return <ContentLines lines={content} category={category} />
}

// ===== Main component =====

type SkillVisualizationProps = {
  sessionId: string
  hideResources?: boolean
  allowCanvasWheel?: boolean
  onSelectResource?: (resource: ResourceBase) => void
}

// ===== Skill list helpers =====

type SkillListEntry = {
  id: string // 子目录名
  name: string // 来自 SKILL.md frontmatter.name
  description: string // 来自 SKILL.md frontmatter.description
  rawMarkdown: string | null // 完整 SKILL.md 文本（详情展开用）
  isLoading: boolean
  error: boolean
}

type SkillListQuery = {
  entries: SkillListEntry[]
  isLoading: boolean
  hasError: boolean
  empty: boolean
}

const SKILL_LIST_PAGE_LIMIT = 50
const SKILL_DESCRIPTION_PREVIEW = 140

function useSkillList(sessionId: string | undefined): SkillListQuery {
  // 1) 列 skills/ 子目录
  const dirQuery = useQuery({
    queryKey: ["solution-skills-dirs", sessionId],
    queryFn: async () => {
      if (!sessionId) return []
      try {
        const entries = await apiFetch<Array<{ name: string; is_dir: boolean }>>(
          `/api/sessions/${encodeURIComponent(sessionId)}/ls/solution_name/skills`,
        )
        return entries
          .filter((e) => e.is_dir)
          .map((e) => e.name)
          .sort()
      } catch {
        // 旧 skill_data/ 回退
        try {
          const entries = await apiFetch<Array<{ name: string; is_dir: boolean }>>(
            `/api/sessions/${encodeURIComponent(sessionId)}/ls/skill_data/skills`,
          )
          return entries
            .filter((e) => e.is_dir)
            .map((e) => e.name)
            .sort()
        } catch {
          return []
        }
      }
    },
    enabled: !!sessionId,
  })

  // 2) 对每个子目录，并行读 SKILL.md（这里 useQueries 用对象写法避免类型复杂）
  const skillIds = dirQuery.data ?? []
  const fileQueries = useQuery({
    queryKey: ["solution-skills-files", sessionId, skillIds],
    queryFn: async () => {
      const results = await Promise.all(
        skillIds.map(async (id) => {
          try {
            const text = await apiFetchText(
              `/api/sessions/${encodeURIComponent(sessionId!)}/files/solution_name/skills/${encodeURIComponent(id)}/SKILL.md`,
            )
            return { id, text }
          } catch {
            // 回退 skill_data/
            try {
              const text = await apiFetchText(
                `/api/sessions/${encodeURIComponent(sessionId!)}/files/skill_data/skills/${encodeURIComponent(id)}/SKILL.md`,
              )
              return { id, text }
            } catch {
              return { id, text: null }
            }
          }
        }),
      )
      return results
    },
    enabled: !!sessionId && skillIds.length > 0,
  })

  const entries: SkillListEntry[] = skillIds.map((id) => {
    const file = fileQueries.data?.find((f) => f.id === id)
    if (fileQueries.isLoading || dirQuery.isLoading) {
      return { id, name: id, description: "", rawMarkdown: null, isLoading: true, error: false }
    }
    if (file?.text == null) {
      return { id, name: id, description: "暂无描述", rawMarkdown: null, isLoading: false, error: true }
    }
    const meta = parseSkillFrontmatter(file.text)
    return {
      id,
      name: meta.name || id,
      description: meta.description || "暂无描述",
      rawMarkdown: file.text,
      isLoading: false,
      error: false,
    }
  })

  return {
    entries,
    isLoading: dirQuery.isLoading || (skillIds.length > 0 && fileQueries.isLoading),
    hasError: fileQueries.isError ?? false,
    empty: !dirQuery.isLoading && skillIds.length === 0,
  }
}

function SkillListEmptyState({ empty }: { empty: boolean }) {
  if (empty) {
    return (
      <div className="rounded-xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--muted))]/30 px-6 py-10 text-center">
        <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]">
          <FileText size={18} />
        </div>
        <p className="text-sm font-medium text-[hsl(var(--foreground))]">还没有技能</p>
        <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
          在左侧面板里添加技能，或在对话中告诉助手需要哪些能力。
        </p>
      </div>
    )
  }
  return (
    <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-center text-xs text-[hsl(var(--muted-foreground))]">
      加载技能清单中…
    </div>
  )
}

function SkillListCard({ entry, expanded, onToggle }: {
  entry: SkillListEntry
  expanded: boolean
  onToggle: () => void
}) {
  if (entry.isLoading) {
    return (
      <div className="flex items-start gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
        <Loader2 className="mt-1 animate-spin text-[hsl(var(--muted-foreground))]" size={14} />
        <div className="min-w-0 flex-1">
          <div className="h-3 w-32 animate-pulse rounded bg-[hsl(var(--muted))]" />
          <div className="mt-2 h-2 w-48 animate-pulse rounded bg-[hsl(var(--muted))]" />
        </div>
      </div>
    )
  }
  const preview = entry.description.length > SKILL_DESCRIPTION_PREVIEW
    ? `${entry.description.slice(0, SKILL_DESCRIPTION_PREVIEW)}…`
    : entry.description
  return (
    <div
      className={`rounded-lg border transition-colors ${
        expanded
          ? "border-purple-500/40 bg-purple-500/5"
          : "border-[hsl(var(--border))] bg-[hsl(var(--card))] hover:border-purple-500/30"
      }`}
    >
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-start gap-3 p-4 text-left"
      >
        <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
          expanded ? "bg-purple-500/25 text-purple-300" : "bg-purple-500/15 text-purple-400"
        }`}>
          <FileText size={15} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium text-[hsl(var(--foreground))]">{entry.name}</span>
            {entry.error && (
              <span className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-500">
                缺少 SKILL.md
              </span>
            )}
          </div>
          {preview && (
            <p className="mt-1 text-xs leading-relaxed text-[hsl(var(--muted-foreground))]">{preview}</p>
          )}
        </div>
        <ChevronDown
          size={14}
          className={`mt-1 shrink-0 text-[hsl(var(--muted-foreground))] transition-transform ${expanded ? "rotate-180" : ""}`}
        />
      </button>
      {expanded && entry.rawMarkdown && (
        <div className="border-t border-[hsl(var(--border))] px-4 pb-4 pt-3">
          <SkillMarkdownPreview markdown={entry.rawMarkdown} />
        </div>
      )}
    </div>
  )
}

function SkillMarkdownPreview({ markdown }: { markdown: string }) {
  const parsed = parseSkillMarkdown(markdown)
  if (parsed.sections.length === 0) {
    return (
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-md bg-[hsl(var(--muted))] p-3 font-mono text-xs leading-6 text-[hsl(var(--foreground))]">
        {markdown}
      </pre>
    )
  }
  return (
    <div className="space-y-3">
      {parsed.sections.map((section, index) => {
        const category = categorizeSection(section.title)
        const style = SECTION_STYLES[category]
        const Icon = style.icon
        return (
          <div
            key={index}
            className="rounded-md border bg-[hsl(var(--background))] p-3"
            style={{ borderColor: `hsl(${style.cssVar} / 0.25)` }}
          >
            <h4 className="mb-2 flex items-center gap-2 text-xs font-medium" style={{ color: `hsl(${style.cssVar})` }}>
              <Icon size={12} />
              {section.title}
            </h4>
            <SectionContent section={section} category={category} />
          </div>
        )
      })}
    </div>
  )
}

// ===== Main component =====

export function SolutionSkillFlowView({ sessionId, hideResources = false, onSelectResource }: SkillVisualizationProps) {
  const skillList = useSkillList(sessionId)
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set())

  const { data: skillInfo, isLoading: infoLoading } = useQuery({
    queryKey: ["skill-info", sessionId],
    queryFn: async () => apiFetch<SkillInfo>(`/api/sessions/${encodeURIComponent(sessionId)}/skill-info`),
    enabled: !!sessionId,
  })

  if (infoLoading) {
    return <div className="flex h-full items-center justify-center"><Loader2 className="animate-spin text-[hsl(var(--muted-foreground))]" size={20} /></div>
  }

  const resources = skillInfo?.resources || { datasource: [], knowledge: [], tools: [], agent: [] }
  const allResources = [...resources.datasource, ...resources.knowledge, ...resources.tools, ...resources.agent]
  const displayName = skillDisplayName({ skill_id: skillInfo?.skill_id, display_name: skillInfo?.display_name }) || "未命名 Solution"

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <div className="flex h-full min-h-0 overflow-auto p-4">
      {/* Left: skill list */}
      <div className={`${hideResources ? "w-full" : "flex-1 pr-4"} space-y-4`}>
        {/* Header */}
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-purple-500/15 text-purple-400">
            <FileText size={17} />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-lg font-semibold text-[hsl(var(--foreground))]">{displayName}</h1>
            <p className="text-xs text-[hsl(var(--muted-foreground))]">
              {skillList.entries.length > 0
                ? `共 ${skillList.entries.length} 个技能`
                : "查看 Solution 中所有技能及其作用"}
            </p>
          </div>
        </div>

        {/* Skill list */}
        {skillList.empty ? (
          <SkillListEmptyState empty={true} />
        ) : skillList.entries.length === 0 && skillList.isLoading ? (
          <SkillListEmptyState empty={false} />
        ) : (
          <div className="space-y-2">
            {skillList.entries.slice(0, SKILL_LIST_PAGE_LIMIT).map((entry) => (
              <SkillListCard
                key={entry.id}
                entry={entry}
                expanded={expandedIds.has(entry.id)}
                onToggle={() => toggleExpanded(entry.id)}
              />
            ))}
            {skillList.entries.length > SKILL_LIST_PAGE_LIMIT && (
              <p className="text-center text-[10px] text-[hsl(var(--muted-foreground))]">
                仅显示前 {SKILL_LIST_PAGE_LIMIT} 个技能
              </p>
            )}
          </div>
        )}
      </div>

      {/* Right sidebar */}
      {!hideResources && (
        <div className="w-56 shrink-0 space-y-4">
          {skillInfo?.tools_by_skill && skillInfo.tools_by_skill.length > 0 && (
            <div>
              <h4 className="mb-2 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
                <Wrench size={12} />
                内嵌工具
              </h4>
              <div className="space-y-2">
                {skillInfo.tools_by_skill.map((tool, i) => {
                  const paramNames = tool.parameters?.required || Object.keys(tool.parameters?.properties || {})
                  return (
                    <div key={i} className="rounded-lg border border-cyan-500/30 bg-cyan-500/5 p-2.5">
                      <div className="mb-1 flex items-center gap-1.5">
                        <Wrench size={12} className="shrink-0 text-cyan-400" />
                        <span className="truncate text-xs font-medium text-cyan-300 font-mono">{tool.name}</span>
                      </div>
                      {tool.description && <p className="mb-1.5 line-clamp-2 text-xs text-[hsl(var(--muted-foreground))]">{tool.description.split("\n")[0]}</p>}
                      {paramNames.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {paramNames.map((p) => (
                            <span key={p} className="rounded border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-1.5 py-0.5 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">{p}</span>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          <div>
            <h4 className="mb-2 text-xs font-medium uppercase tracking-wide text-[hsl(var(--muted-foreground))]">关联资源</h4>
            {allResources.length > 0 ? (
              <div className="space-y-2">
                {allResources.map((item, i) => {
                  const handleClick = () => {
                    if (!onSelectResource) return
                    onSelectResource({
                      ...(item as unknown as ResourceBase),
                      id: String(item.id ?? i),
                      name: getResourceName(item),
                    } as ResourceBase)
                  }
                  return (
                    <button
                      type="button"
                      key={item.id || i}
                      onClick={handleClick}
                      disabled={!onSelectResource}
                      className="flex w-full items-center gap-2 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-left transition-colors hover:border-purple-500/40 hover:bg-purple-500/5 disabled:cursor-default disabled:hover:border-[hsl(var(--border))] disabled:hover:bg-[hsl(var(--card))]"
                    >
                      {getResourceIcon(item)}
                      <span className="flex-1 truncate text-sm text-[hsl(var(--foreground))]">{getResourceName(item)}</span>
                    </button>
                  )
                })}
              </div>
            ) : (
              <div className="rounded-lg border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--muted))]/30 px-3 py-4 text-center text-[11px] leading-relaxed text-[hsl(var(--muted-foreground))]">
                还没有关联资源
                <br />
                <span>在对话里告诉助手需要哪些数据/工具</span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
