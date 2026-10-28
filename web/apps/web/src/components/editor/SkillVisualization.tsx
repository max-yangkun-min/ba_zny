import { MarkdownContent, skillDisplayName } from "@/agent"
import { parseFrontmatter, splitFrontmatter } from "@agent/collab-editor"
import { useQuery } from "@tanstack/react-query"
import { ArrowDown, Loader2, MessageSquareMore, Zap } from "lucide-react"
import { createContext, useContext, useEffect, useState } from "react"
import { cn } from "@/lib/utils"
import { MermaidDiagram } from "../MermaidDiagram"
import { sessionFileTextQueryOptions } from "@/lib/session-file-query"
import { useSkillInfo } from "../skill-editor/skill-info-query"

const SKILL_MD_PATH = "skill_data/SKILL.md"

/** 混合型:正文步骤里写了「运行流程 `x`」且 flows/x.yaml 存在,该步画实线 ⚡,点开进流程。 */
export const SkillFlowRefsContext = createContext<{ names: string[]; open: (name: string) => void } | null>(null)

const FLOW_REF_RE = /运行流程\s*`([a-z0-9][a-z0-9_-]{0,63})`/

export function referencedFlow(text: string, names: readonly string[]): string | null {
  const name = FLOW_REF_RE.exec(text)?.[1]
  return name && names.includes(name) ? name : null
}

// 步骤原文里这些说法 = 这一步会停下来问人(子智能体/固定流程里不能问,正文步骤可以)
const ASK_RE = /问(用户|他|她|清|一次)|请用户|询问|向用户确认|让用户(选|确认|勾选)|选择题|AskUserQuestion/

// 先认明确的步骤节,没有再放宽,免得「工具使用方法」这类节抢在真正的步骤前面
const STEP_TITLE_RES = [/执行流程|步骤|怎么做|做法|工作流程|操作流程/, /流程|执行|操作|过程|方法|工作方式/]
const LIST_ITEM_RE = /^(?:[-*]|\d+\.)\s+/

type OutlineStep = { label: string; text: string }

function shortLabel(text: string): string {
  const plain = text.replace(/\*\*/g, "").replace(/`/g, "").trim()
  const head = plain.split(/[：:]/)[0].trim() || plain
  return head.length > 16 ? `${head.slice(0, 16)}…` : head
}

export function numberedSteps(lines: string[]): OutlineStep[] {
  // 编号项连同其后的子项(- / *)一起算一步(「运行流程 `x`」可能写在子项里);缩进已被剥掉,普通段落不算,免得列表后的说明串进最后一步
  const items: { line: string; body: string[] }[] = []
  let inFence = false
  for (const raw of lines) {
    const l = raw.trim()
    if (l.startsWith("```")) inFence = !inFence
    else if (inFence || !l) continue
    // 不缩进的编号才是一步;缩进的编号/子项都归到上一步
    else if (/^\d+\.\s/.test(raw)) items.push({ line: l, body: [l] })
    else if (/^\s/.test(raw) || /^[-*]\s/.test(l)) items.at(-1)?.body.push(l)
  }
  return items.map(({ line, body }) => ({ label: shortLabel(line.replace(/^\d+\.\s*/, "")), text: body.join("\n") }))
}

type Section = { title: string; lines: string[]; subsections: { title: string; lines: string[] }[] }

// 保留缩进(numberedSteps 靠它区分嵌套编号),只去掉空行和行尾空白
function toLines(text: string): string[] {
  return text.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim())
}

function nameAndDescription(frontmatter: string | null): { name: string; description: string } {
  if (!frontmatter) return { name: "", description: "" }
  const fields = parseFrontmatter(frontmatter)
  if (fields) return { name: fields.name || fields.title || "", description: fields.description || "" }
  // 头里有解析器认不出的写法(未缩进列表、注释)时退回逐行取,别把名称描述一起丢掉
  const pick = (key: string) => frontmatter.match(new RegExp(`^${key}:\\s*["']?([^"'\\n]+)["']?`, "m"))?.[1].trim() ?? ""
  return { name: pick("name") || pick("title"), description: pick("description") }
}

export function parseSkill(raw: string): { name: string; description: string; sections: Section[] } {
  const { frontmatter, body } = splitFrontmatter(raw)
  const sections: Section[] = []
  for (const chunk of body.split(/^##\s+/m).slice(1)) {
    const [title, ...rest] = chunk.split("\n")
    const parts = rest.join("\n").split(/^###\s+/m)
    sections.push({
      title: title.trim(),
      lines: toLines(parts[0]),
      subsections: parts.slice(1).map((sub) => {
        const [subTitle, ...subRest] = sub.split("\n")
        return { title: subTitle.trim(), lines: toLines(subRest.join("\n")) }
      }),
    })
  }
  return { ...nameAndDescription(frontmatter), sections }
}

/** 取「执行流程 / 步骤 / 怎么做」一节:### 小节优先,否则编号列表。 */
/** 取「执行流程 / 步骤 / 怎么做」一节:编号列表优先(### 小节常是「输入格式」之类的补充),没有编号再用 ### 小节。 */
export function skillSteps(sections: Section[]): { section: Section | null; steps: OutlineStep[] } {
  for (const titleRe of STEP_TITLE_RES) {
    for (const section of sections) {
      if (!titleRe.test(section.title)) continue
      const numbered = numberedSteps(section.lines)
      const steps =
        numbered.length > 0
          ? numbered
          : section.subsections.map((sub) => ({
              label: shortLabel(sub.title.replace(/^步骤\s*\d+\s*[：:]?\s*/, "")),
              text: [sub.title, ...sub.lines.map((l) => l.trim())].join("\n"),
            }))
      if (steps.length > 0) return { section, steps }
    }
  }
  return { section: null, steps: [] }
}

/** 编号步骤节里不属于任何一步的段落:不缩进、不是编号也不是子项的行。 */
function notesOutsideSteps(lines: string[]): string[] {
  return proseLines(lines.filter((raw) => !/^\s/.test(raw))).filter((l) => !LIST_ITEM_RE.test(l))
}

/** 只画了 Mermaid 图、没写编号步骤的步骤节(develop-skill 规范允许):退回直接画那张图。 */
export function stepsDiagram(sections: Section[]): string | null {
  for (const titleRe of STEP_TITLE_RES) {
    for (const section of sections) {
      if (!titleRe.test(section.title)) continue
      const code = /```mermaid\s*\n([\s\S]*?)```/.exec(section.lines.join("\n"))?.[1]
      if (code?.trim()) return code.trim()
    }
  }
  return null
}

/** 一节里不是代码块、不是表格的正文行(去缩进)。 */
function proseLines(lines: string[]): string[] {
  const out: string[] = []
  let inFence = false
  for (const raw of lines) {
    const l = raw.trim()
    if (l.startsWith("```")) inFence = !inFence
    else if (!inFence && !l.startsWith("|")) out.push(l)
  }
  return out
}

type StepKind = "flow" | "ask" | "suggest"

function stepKind(text: string, names: readonly string[]): { kind: StepKind; flow: string | null } {
  const flow = referencedFlow(text, names)
  if (flow) return { kind: "flow", flow }
  return { kind: ASK_RE.test(text) ? "ask" : "suggest", flow: null }
}

const KIND_TAG: Record<StepKind, string> = { flow: "固定流程", ask: "会问你", suggest: "建议" }

function StepNode({
  index,
  step,
  selected,
  onSelect,
}: {
  index: number
  step: OutlineStep
  selected: boolean
  onSelect: () => void
}) {
  const refs = useContext(SkillFlowRefsContext)
  const { kind, flow } = stepKind(step.text, refs?.names ?? [])
  return (
    <button
      type="button"
      onClick={() => (flow && refs ? refs.open(flow) : onSelect())}
      title={flow ? `固定步骤 ${flow}(点开查看)` : "点开看这一步的原文"}
      data-kind={kind}
      className={cn(
        "flex w-full max-w-sm items-center gap-2 rounded-lg border-[1.5px] bg-card px-3 py-2 text-left text-sm transition-shadow",
        kind === "flow" && "border-violet-500 bg-violet-500/10 hover:bg-violet-500/15",
        kind === "ask" && "border-dashed border-amber-500/80",
        kind === "suggest" && "border-dashed border-muted-foreground/50",
        selected && "ring-2 ring-violet-500/30",
      )}
    >
      <span className="text-xs text-muted-foreground">{index + 1}.</span>
      <span className="min-w-0 flex-1 truncate text-foreground">{step.label}</span>
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded px-1.5 text-[10.5px]",
          kind === "flow" && "border border-violet-500 text-violet-600",
          kind === "ask" && "border border-amber-500/80 text-amber-600",
          kind === "suggest" && "border border-dashed border-muted-foreground/50 text-muted-foreground",
        )}
      >
        {kind === "flow" ? <Zap size={10} /> : kind === "ask" ? <MessageSquareMore size={10} /> : null}
        {kind === "flow" ? flow : KIND_TAG[kind]}
      </span>
    </button>
  )
}

function SideCard({ title, lines }: { title: string; lines: string[] }) {
  if (lines.length === 0) return null
  const items = lines.filter((l) => LIST_ITEM_RE.test(l))
  return (
    <div className="rounded-lg border border-border bg-card px-3 py-2 text-xs">
      <div className="mb-1 font-semibold text-muted-foreground">{title}</div>
      {items.length > 0 ? (
        <ul className="list-disc space-y-0.5 pl-4 text-foreground/80">
          {items.slice(0, 6).map((line, i) => (
            <li key={i} className="line-clamp-2">
              {line.replace(LIST_ITEM_RE, "").replace(/\*\*/g, "")}
            </li>
          ))}
        </ul>
      ) : (
        <p className="line-clamp-4 text-foreground/80">{lines.join(" ").replace(/\*\*/g, "")}</p>
      )}
    </div>
  )
}

interface SkillVisualizationProps {
  sessionId: string
}

/** 普通 / 混合型技能的可视化:SKILL.md 的步骤画成纵向步骤图(虚线建议、橙色会问你、紫色 ⚡ 固定流程),其余各节收进右侧。 */
export function SkillVisualization({ sessionId }: SkillVisualizationProps) {
  const { data: content, isLoading: contentLoading } = useQuery(sessionFileTextQueryOptions(sessionId, SKILL_MD_PATH))
  const { data: skillInfo, isLoading: infoLoading } = useSkillInfo(sessionId)
  const [selected, setSelected] = useState<number | null>(null)
  // 换会话或 SKILL.md 被改后,原来选中的序号指向的已不是同一步
  // biome-ignore lint/correctness/useExhaustiveDependencies: 依赖本身就是重置的触发条件
  useEffect(() => setSelected(null), [sessionId, content])

  if (contentLoading || infoLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="animate-spin text-muted-foreground" size={24} />
      </div>
    )
  }
  if (!content) {
    return <div className="flex h-full items-center justify-center text-muted-foreground">无法加载 SKILL.md</div>
  }

  const parsed = parseSkill(content)
  const { section: stepSection, steps } = skillSteps(parsed.sections)
  const diagram = steps.length === 0 ? stepsDiagram(parsed.sections) : null
  const sideCards = parsed.sections.flatMap((section) => {
    if (section !== stepSection) {
      return [{ title: section.title, lines: proseLines([...section.lines, ...section.subsections.flatMap((sub) => [sub.title, ...sub.lines])]) }]
    }
    // 步骤节里画不进步骤图的说明文字(编号步骤之外的段落、没被当成步骤的 ### 小节)
    const rest =
      numberedSteps(section.lines).length > 0
        ? [...notesOutsideSteps(section.lines), ...section.subsections.flatMap((sub) => [sub.title, ...proseLines(sub.lines)])]
        : proseLines(section.lines)
    return [{ title: `${section.title}·说明`, lines: rest }]
  })
  const current = selected !== null ? steps[selected] : null
  const title = skillDisplayName({ skill_id: skillInfo?.skill_id, display_name: skillInfo?.display_name }) || parsed.name

  return (
    <div className="h-full min-h-0 overflow-auto bg-[radial-gradient(hsl(var(--border))_1px,transparent_1px)] [background-size:18px_18px] p-5">
      <div className="mb-3 rounded-lg border border-border bg-card px-4 py-3">
        <div className="text-base font-semibold text-foreground">{title || "未命名技能"}</div>
        {parsed.description ? <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{parsed.description}</p> : null}
      </div>
      <div className="mb-4 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <i className="inline-block h-3 w-5 rounded-sm border-[1.5px] border-dashed border-muted-foreground/50" />
          建议：模型按说明灵活处理
        </span>
        <span className="inline-flex items-center gap-1">
          <i className="inline-block h-3 w-5 rounded-sm border-[1.5px] border-dashed border-amber-500/80" />
          会停下来问你
        </span>
        <span className="inline-flex items-center gap-1">
          <i className="inline-block h-3 w-5 rounded-sm border-[1.5px] border-violet-500 bg-violet-500/10" />
          ⚡ 固定流程，点开看流程图
        </span>
      </div>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_240px]">
        <div className="flex flex-col items-center">
          {diagram ? (
            <div className="w-full rounded-lg border border-border bg-card p-3">
              <MermaidDiagram code={diagram} />
            </div>
          ) : steps.length === 0 ? (
            <div className="w-full max-w-sm rounded-lg border-[1.5px] border-dashed border-muted-foreground/50 bg-card px-4 py-3 text-xs leading-5 text-muted-foreground">
              SKILL.md 里还没有「执行流程 / 步骤 / 怎么做」这一节的编号步骤，画不出步骤图。可以跟助手说「补一个执行流程」。
            </div>
          ) : (
            <>
              <span className="rounded-full bg-muted px-3 py-0.5 text-[11px] text-muted-foreground">开始</span>
              {steps.map((step, index) => (
                <div key={index} className="flex w-full flex-col items-center">
                  <ArrowDown size={14} className="my-1 text-muted-foreground/60" />
                  <StepNode
                    index={index}
                    step={step}
                    selected={selected === index}
                    onSelect={() => setSelected(selected === index ? null : index)}
                  />
                </div>
              ))}
              <ArrowDown size={14} className="my-1 text-muted-foreground/60" />
              <span className="rounded-full bg-muted px-3 py-0.5 text-[11px] text-muted-foreground">完成</span>
              <div className="mt-3 w-full max-w-sm rounded-lg border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
                {current ? (
                  <MarkdownContent className="prose prose-sm max-w-none text-xs">{current.text}</MarkdownContent>
                ) : (
                  "点上面的步骤看原文"
                )}
              </div>
            </>
          )}
        </div>

        <div className="flex flex-col gap-2.5">
          {sideCards.map((card, i) => (
            <SideCard key={i} title={card.title} lines={card.lines} />
          ))}
          {skillInfo?.tools_by_skill?.length ? (
            <div className="rounded-lg border border-border bg-card px-3 py-2 text-xs">
              <div className="mb-1 font-semibold text-muted-foreground">技能内嵌工具</div>
              {skillInfo.tools_by_skill.map((tool) => (
                <div key={tool.name} className="truncate font-mono text-foreground/80" title={tool.description}>
                  {tool.name}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
