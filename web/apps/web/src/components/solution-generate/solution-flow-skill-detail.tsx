import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@blade-hq/ui/components/collapsible"
import { useState } from "react"
import {
  ChevronDown,
  ChevronRight,
  Code2,
  Database,
  FileCode,
  FileText,
  GitBranch,
  ListChecks,
  ListOrdered,
  ScrollText,
  Sparkles,
  Tag,
  Terminal,
  Wrench,
  AlertCircle,
} from "lucide-react"
import { SolutionMermaidDiagram } from "./SolutionMermaidDiagram"
import type { SkillNodeData } from "./solution-flow-graph"

export function Label({ children }: { children: React.ReactNode }) {
  return <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">{children}</span>
}

export function Field({ label, value }: { label: string; value: string }) {
  if (!value) return null
  return (
    <div>
      <Label>{label}</Label>
      <p className="mt-0.5 text-xs font-medium text-foreground">{value}</p>
    </div>
  )
}

export function Badge({ label, value, accent }: { label: string; value: string; accent?: "amber" | "zinc" | "emerald" }) {
  const accentCls = accent === "amber"
    ? "bg-amber-500/10 text-amber-300"
    : accent === "emerald"
      ? "bg-emerald-500/10 text-emerald-300"
      : accent === "zinc"
        ? "bg-zinc-500/10 text-zinc-300"
        : "bg-muted text-foreground"
  return (
    <div className={`flex flex-col items-center justify-center rounded-lg px-2 py-1.5 ${accentCls}`}>
      <span className="text-[9px] uppercase tracking-wide opacity-70">{label}</span>
      <span className="text-sm font-bold">{value}</span>
    </div>
  )
}

// ===== Skill Detail Body (rich view for skill kind) =====

export const SECTION_LABELS: Record<string, string> = {
  when_to_use: "何时使用",
  workflow: "工作流程",
  principles: "工作原则",
  notices: "注意事项",
  prerequisites: "前置条件",
  outputs: "输出要求",
  verification: "验证方式",
}

// 折叠段：默认展开前两个（何时使用、工作流程），其余收起。
export function CollapsibleSection({
  title,
  defaultOpen = false,
  count,
  children,
  icon,
}: {
  title: string
  defaultOpen?: boolean
  count?: number
  children: React.ReactNode
  icon?: React.ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="overflow-hidden rounded-lg border border-border/60"
    >
      <CollapsibleTrigger className="flex w-full items-center justify-between bg-muted/40 px-3 py-2 text-left transition-colors hover:bg-muted/70">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          {icon}
          {title}
          {typeof count === "number" && count > 0 && (
            <span className="ml-1 rounded-full bg-background px-1.5 py-px text-[9px] font-medium text-muted-foreground">
              {count}
            </span>
          )}
        </span>
        <ChevronDown
          size={12}
          className={`shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="px-3 py-2.5">{children}</CollapsibleContent>
    </Collapsible>
  )
}

// 简易 Markdown 渲染（标题 / 段落 / 列表 / 行内代码 / 引用）
// 避免引入完整 markdown 库，因为 SKILL.md 段落格式相对固定
export function MiniMarkdown({ source }: { source: string }) {
  const lines = source.split("\n")
  const out: React.ReactNode[] = []
  let para: string[] = []
  let listBuf: string[] = []
  let codeBuf: string[] = []
  let inCode = false

  const flushPara = () => {
    if (para.length === 0) return
    out.push(
      <p key={`p-${out.length}`} className="text-xs leading-relaxed text-muted-foreground">
        {renderInline(para.join(" "))}
      </p>,
    )
    para = []
  }
  const flushList = () => {
    if (listBuf.length === 0) return
    out.push(
      <ul key={`ul-${out.length}`} className="space-y-1">
        {listBuf.map((item, i) => (
          <li key={i} className="flex gap-1.5 text-xs leading-relaxed text-muted-foreground">
            <span className="mt-1.5 inline-block h-1 w-1 shrink-0 rounded-full bg-muted-foreground/60" />
            <span>{renderInline(item)}</span>
          </li>
        ))}
      </ul>,
    )
    listBuf = []
  }
  const flushCode = () => {
    if (codeBuf.length === 0) return
    out.push(
      <pre
        key={`pre-${out.length}`}
        className="overflow-x-auto rounded-md bg-background p-2 text-[10px] leading-relaxed text-foreground"
      >
        <code>{codeBuf.join("\n")}</code>
      </pre>,
    )
    codeBuf = []
  }

  for (const raw of lines) {
    const line = raw
    if (line.trim().startsWith("```")) {
      flushPara()
      flushList()
      if (inCode) {
        flushCode()
        inCode = false
      } else {
        inCode = true
      }
      continue
    }
    if (inCode) {
      codeBuf.push(line)
      continue
    }
    const t = line.trim()
    if (t.startsWith("### ")) {
      flushPara()
      flushList()
      out.push(
        <h4 key={`h4-${out.length}`} className="text-xs font-semibold text-foreground">
          {renderInline(t.slice(4))}
        </h4>,
      )
    } else if (t.startsWith("## ")) {
      flushPara()
      flushList()
      out.push(
        <h3 key={`h3-${out.length}`} className="text-sm font-semibold text-foreground">
          {renderInline(t.slice(3))}
        </h3>,
      )
    } else if (t.startsWith("- ") || t.startsWith("* ")) {
      flushPara()
      listBuf.push(t.slice(2))
    } else if (/^\d+\.\s/.test(t)) {
      flushPara()
      listBuf.push(t.replace(/^\d+\.\s/, ""))
    } else if (t === "") {
      flushPara()
      flushList()
    } else if (t.startsWith("> ")) {
      flushPara()
      flushList()
      out.push(
        <blockquote
          key={`q-${out.length}`}
          className="border-l-2 border-border pl-2 text-xs italic text-muted-foreground"
        >
          {renderInline(t.slice(2))}
        </blockquote>,
      )
    } else {
      flushList()
      para.push(t)
    }
  }
  flushPara()
  flushList()
  flushCode()
  return <div className="space-y-2">{out}</div>
}

// 把 `code`、**bold**、_italic_、[[link]] 转成 React 节点
export function renderInline(text: string): React.ReactNode {
  const tokens: React.ReactNode[] = []
  let key = 0
  const re = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\[\[[^\]]+\]\])/g
  let last = 0
  let m = re.exec(text)
  while (m !== null) {
    if (m.index > last) tokens.push(text.slice(last, m.index))
    const tok = m[0]
    if (tok.startsWith("`")) {
      tokens.push(
        <code
          key={key++}
          className="rounded bg-background px-1 py-0.5 font-mono text-[10px] text-foreground"
        >
          {tok.slice(1, -1)}
        </code>,
      )
    } else if (tok.startsWith("**")) {
      tokens.push(
        <strong key={key++} className="font-semibold text-foreground">
          {tok.slice(2, -2)}
        </strong>,
      )
    } else if (tok.startsWith("__")) {
      tokens.push(
        <strong key={key++} className="font-semibold text-foreground">
          {tok.slice(2, -2)}
        </strong>,
      )
    } else if (tok.startsWith("[[")) {
      tokens.push(
        <span
          key={key++}
          className="rounded bg-violet-500/10 px-1 py-0.5 text-[10px] text-violet-300"
          title="技能引用"
        >
          {tok.slice(2, -2)}
        </span>,
      )
    }
    last = m.index + tok.length
    m = re.exec(text)
  }
  if (last < text.length) tokens.push(text.slice(last))
  return tokens
}

// Skill 详情主体：分段、可折叠、自带 mermaid 渲染
export function SkillDetailBody({ data }: { data: Record<string, unknown> }) {
  const skill = data as unknown as SkillNodeData
  const sections = skill.sections || {}
  const toolDetails = skill.tool_details || []
  const scripts = skill.scripts || []
  const steps = skill.steps || []
  const skillResources = skill.skill_resources || []
  const sectionEntries = Object.entries(sections).filter(([, v]) => v?.trim())

  return (
    <div className="space-y-3">
      {/* 标题 + 来源 */}
      <div>
        <div className="flex items-center gap-2">
          <h2 className="text-base font-bold text-foreground">{skill.name}</h2>
          <span
            className={`rounded-md border px-1.5 py-0.5 text-[9px] font-medium ${
              skill.source === "imported"
                ? "border-violet-500/30 bg-violet-500/15 text-violet-300"
                : skill.source === "builtin"
                  ? "border-sky-500/30 bg-sky-500/15 text-sky-300"
                  : "border-zinc-500/30 bg-zinc-500/20 text-zinc-300"
            }`}
          >
            {skill.source_label}
          </span>
        </div>
        {skill.origin_skill_id && (
          <p className="mt-0.5 break-all font-mono text-[10px] text-muted-foreground/70">
            源 ID：{skill.origin_skill_id}
          </p>
        )}
      </div>

      {/* 描述 + 摘要 */}
      {skill.description && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          {skill.description}
        </p>
      )}
      {skill.summary && skill.summary !== skill.description && (
        <div className="rounded-md bg-violet-500/5 px-2.5 py-1.5 text-[11px] italic text-violet-200/80">
          {skill.summary}
        </div>
      )}

      {/* 数量徽标 */}
      <div className="grid grid-cols-4 gap-1.5">
        <Badge label="步骤" value={`${skill.step_count || 0}`} accent="amber" />
        <Badge label="工具" value={`${skill.tool_count || 0}`} accent="amber" />
        <Badge label="脚本" value={`${skill.script_count || 0}`} accent="zinc" />
        <Badge label="资源" value={`${skill.resource_count || 0}`} accent="emerald" />
      </div>

      {/* BladeHub 附加：版本号 / allowed-tools / sandbox / 入口文件 */}
      {(skill.latest_version || (skill.allowed_tools && skill.allowed_tools.length > 0) ||
        skill.sandbox_type || skill.has_command_md) && (
        <div className="rounded-md border border-violet-500/20 bg-violet-500/5 p-2 text-[10px]">
          {skill.latest_version && (
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">版本</span>
              <span className="font-mono font-semibold text-violet-300">v{skill.latest_version}</span>
              {skill.release_version && skill.release_version !== skill.latest_version && (
                <span className="text-muted-foreground/60">
                  发布 {skill.release_version}
                </span>
              )}
            </div>
          )}
          {skill.sandbox_type && (
            <div className="mt-1 flex items-center gap-2">
              <span className="text-muted-foreground">沙盒</span>
              <span className="rounded bg-background px-1.5 py-px font-mono text-violet-300">
                {skill.sandbox_type}
              </span>
            </div>
          )}
          {skill.allowed_tools && skill.allowed_tools.length > 0 && (
            <div className="mt-1.5">
              <div className="text-muted-foreground">允许的工具</div>
              <div className="mt-1 flex flex-wrap gap-1">
                {skill.allowed_tools.map((t) => (
                  <span
                    key={t}
                    className="rounded bg-background px-1.5 py-px font-mono text-violet-300"
                  >
                    {t}
                  </span>
                ))}
              </div>
            </div>
          )}
          {skill.entry_file && skill.entry_file !== "SKILL.md" && (
            <div className="mt-1 flex items-center gap-2 text-muted-foreground">
              <span>入口</span>
              <span className="font-mono text-violet-300">{skill.entry_file}</span>
            </div>
          )}
        </div>
      )}

      {/* frontmatter 元数据 */}
      {skill.frontmatter_keys && skill.frontmatter_keys.length > 0 && (
        <details className="rounded-md border border-border/40 bg-muted/30 px-2.5 py-1.5 text-[10px]">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
            元数据 ({skill.frontmatter_keys.length} 个字段)
          </summary>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {skill.frontmatter_keys.map((k) => (
              <span
                key={k}
                className="rounded bg-background px-1.5 py-0.5 font-mono text-[9px] text-muted-foreground"
              >
                {k}
              </span>
            ))}
          </div>
        </details>
      )}

      {/* SKILL.md 段落（何时使用 / 工作原则 / 注意事项 等） */}
      {sectionEntries.length > 0 && (
        <div className="space-y-1.5">
          {sectionEntries.map(([key, content], idx) => (
            <CollapsibleSection
              key={key}
              title={SECTION_LABELS[key] || key}
              defaultOpen={key === "when_to_use" || (idx === 0)}
              icon={
                key === "when_to_use" ? (
                  <Sparkles size={11} className="text-amber-400" />
                ) : key === "principles" ? (
                  <ScrollText size={11} className="text-blue-400" />
                ) : key === "notices" ? (
                  <AlertCircle size={11} className="text-orange-400" />
                ) : key === "prerequisites" ? (
                  <ListChecks size={11} className="text-emerald-400" />
                ) : (
                  <ChevronRight size={11} className="text-zinc-400" />
                )
              }
            >
              <MiniMarkdown source={content} />
            </CollapsibleSection>
          ))}
        </div>
      )}

      {/* 工作流程步骤 */}
      {steps.length > 0 && (
        <CollapsibleSection
          title="工作流程"
          defaultOpen={true}
          count={steps.length}
          icon={<ListOrdered size={11} className="text-amber-400" />}
        >
          <ol className="space-y-1.5">
            {steps.map((s) => (
              <li key={s.n} className="flex gap-2 text-xs leading-relaxed">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-amber-500/15 text-[10px] font-semibold text-amber-300">
                  {s.n}
                </span>
                <span className="text-muted-foreground">{renderInline(s.label)}</span>
              </li>
            ))}
          </ol>
        </CollapsibleSection>
      )}

      {/* Mermaid 流程图 */}
      {skill.mermaid && (
        <CollapsibleSection
          title="流程图"
          defaultOpen={false}
          icon={<GitBranch size={11} className="text-violet-400" />}
        >
          <SolutionMermaidDiagram code={skill.mermaid} className="rounded-md bg-background p-2" />
          <details className="mt-2">
            <summary className="cursor-pointer text-[10px] text-muted-foreground hover:text-foreground">
              查看原始 Mermaid 代码
            </summary>
            <pre className="mt-1 overflow-x-auto rounded bg-background p-2 text-[10px] leading-relaxed text-foreground">
              <code>{skill.mermaid}</code>
            </pre>
          </details>
        </CollapsibleSection>
      )}

      {/* 工具列表（带描述 + 参数）*/}
      {toolDetails.length > 0 && (
        <CollapsibleSection
          title="工具"
          defaultOpen={false}
          count={toolDetails.length}
          icon={<Wrench size={11} className="text-amber-400" />}
        >
          <ul className="space-y-2">
            {toolDetails.map((t) => (
              <li
                key={t.name}
                className="rounded-md border border-amber-500/15 bg-amber-500/5 p-2"
              >
                <div className="flex items-center gap-1.5">
                  <Wrench size={11} className="shrink-0 text-amber-400" />
                  <span className="font-mono text-xs font-semibold text-amber-300">
                    {t.name}
                  </span>
                  {t.name !== t.display_name && t.display_name && (
                    <span className="text-[10px] text-muted-foreground">
                      ({t.display_name})
                    </span>
                  )}
                </div>
                {t.description && (
                  <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                    {t.description}
                  </p>
                )}
                {t.params.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1">
                    {t.params.map((p) => (
                      <span
                        key={p}
                        className="rounded bg-background px-1.5 py-px font-mono text-[9px] text-muted-foreground"
                      >
                        {p}
                      </span>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </CollapsibleSection>
      )}

      {/* 脚本列表 */}
      {scripts.length > 0 && (
        <CollapsibleSection
          title="脚本"
          defaultOpen={false}
          count={scripts.length}
          icon={<FileCode size={11} className="text-zinc-400" />}
        >
          <ul className="grid grid-cols-1 gap-1">
            {scripts.map((s) => (
              <li
                key={s.name}
                className="flex items-center gap-2 rounded-md border border-zinc-500/15 bg-zinc-500/5 px-2 py-1"
              >
                {s.kind === "shell" ? (
                  <Terminal size={11} className="shrink-0 text-emerald-400" />
                ) : s.kind === "python" ? (
                  <Code2 size={11} className="shrink-0 text-blue-400" />
                ) : (
                  <FileText size={11} className="shrink-0 text-zinc-400" />
                )}
                <span className="font-mono text-[11px] text-muted-foreground">
                  {s.name}
                </span>
                <span className="ml-auto text-[9px] uppercase tracking-wide text-muted-foreground/60">
                  {s.kind}
                </span>
              </li>
            ))}
          </ul>
        </CollapsibleSection>
      )}

      {/* 资源列表 */}
      {skillResources.length > 0 && (
        <CollapsibleSection
          title="依赖资源"
          defaultOpen={false}
          count={skillResources.length}
          icon={<Database size={11} className="text-emerald-400" />}
        >
          <ul className="space-y-1.5">
            {skillResources.map((r) => (
              <li
                key={r.id}
                className="flex items-start gap-2 rounded-md border border-emerald-500/15 bg-emerald-500/5 p-2"
              >
                <Database size={11} className="mt-0.5 shrink-0 text-emerald-400" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-medium text-emerald-200">{r.name}</span>
                    <span className="rounded bg-background px-1.5 py-px text-[9px] uppercase text-muted-foreground">
                      {r.type}
                    </span>
                    {r.subtype && (
                      <span className="text-[9px] text-muted-foreground">
                        · {r.subtype}
                      </span>
                    )}
                  </div>
                  {r.description && (
                    <p className="mt-0.5 text-[10px] leading-relaxed text-muted-foreground">
                      {r.description}
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </CollapsibleSection>
      )}

      {/* BladeHub 特有：版本历史（来自 metadata.json）*/}
      {skill.versions && skill.versions.length > 0 && (
        <CollapsibleSection
          title="版本历史"
          defaultOpen={false}
          count={skill.versions.length}
          icon={<Tag size={11} className="text-violet-400" />}
        >
          <ol className="space-y-1.5">
            {skill.versions.map((v) => (
              <li
                key={v.version}
                className="flex items-center gap-2 rounded-md border border-violet-500/15 bg-violet-500/5 px-2 py-1.5"
              >
                <Tag size={10} className="shrink-0 text-violet-400" />
                <span className="font-mono text-[11px] font-semibold text-violet-300">
                  v{v.version}
                </span>
                {v.created_at && (
                  <span className="ml-auto font-mono text-[10px] text-muted-foreground/60">
                    {v.created_at.replace("T", " ").replace(/\..*$/, "")}
                  </span>
                )}
              </li>
            ))}
          </ol>
          {skill.has_versions_dir && (
            <p className="mt-2 text-[10px] text-muted-foreground/60">
              · 旧版本快照保留在 <code className="rounded bg-background px-1">versions/</code> 目录
            </p>
          )}
        </CollapsibleSection>
      )}

      {/* BladeHub 特有：附加文档 references/ */}
      {skill.references && skill.references.length > 0 && (
        <CollapsibleSection
          title="附加文档"
          defaultOpen={false}
          count={skill.references.length}
          icon={<ScrollText size={11} className="text-sky-400" />}
        >
          <ul className="grid grid-cols-1 gap-1">
            {skill.references.map((r) => (
              <li
                key={r}
                className="flex items-center gap-2 rounded-md border border-sky-500/15 bg-sky-500/5 px-2 py-1"
              >
                <FileText size={10} className="shrink-0 text-sky-400" />
                <span className="font-mono text-[11px] text-muted-foreground">
                  {r}
                </span>
              </li>
            ))}
          </ul>
        </CollapsibleSection>
      )}

      {/* BladeHub 特有：数据文件 data/ */}
      {skill.data_files && skill.data_files.length > 0 && (
        <CollapsibleSection
          title="数据文件"
          defaultOpen={false}
          count={skill.data_files.length}
          icon={<Database size={11} className="text-sky-400" />}
        >
          <ul className="grid grid-cols-1 gap-1">
            {skill.data_files.slice(0, 30).map((d) => (
              <li
                key={d}
                className="flex items-center gap-2 rounded-md border border-sky-500/15 bg-sky-500/5 px-2 py-1"
              >
                <Database size={10} className="shrink-0 text-sky-400" />
                <span className="font-mono text-[11px] text-muted-foreground">
                  {d}
                </span>
              </li>
            ))}
            {skill.data_files.length > 30 && (
              <li className="px-2 py-1 text-[10px] text-muted-foreground/60">
                …还有 {skill.data_files.length - 30} 个文件未显示
              </li>
            )}
          </ul>
        </CollapsibleSection>
      )}
    </div>
  )
}

