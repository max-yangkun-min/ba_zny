import { Check, ChevronRight, CircleSlash, Loader2, X, Zap } from "lucide-react"
import { useMemo, useState, type ReactNode } from "react"
import { cn } from "../lib/utils"
import type { AgentLoopInfo, WorkflowRunEntry } from "@blade-hq/agent-client"
import { useSessionState } from "./runtime/session-source"
import type { ChatMessage, ToolCallInfo } from "@blade-hq/agent-client/internal"
import { AgentLoopBlock } from "./AgentLoopBlock"
import { useSessionSkills } from "../rich-input/services"
import type { InputSessionSkill } from "./runtime/input-services"

interface Props {
  toolCall: ToolCallInfo
  sessionId: string
}

const EMPTY_ENTRIES: WorkflowRunEntry[] = []
const NO_SKILLS: InputSessionSkill[] = []

/** 标题里的技能 id 换成会话技能列表里的中文名;查不到(未加载/已卸载)就保留 id。 */
export function workflowTitle(name: string, argumentsJson: string, skills: readonly Pick<InputSessionSkill, "skill_id" | "display_name">[]): string {
  let skillId = ""
  try {
    const raw = JSON.parse(argumentsJson)?.skill_id
    skillId = typeof raw === "string" ? raw.trim() : ""
  } catch {
  }
  const displayName = skillId ? skills.find((skill) => skill.skill_id === skillId)?.display_name?.trim() : ""
  return displayName ? name.replace(`「${skillId}」`, () => `「${displayName}」`) : name
}

function synthToolCall(loopName: string, info: AgentLoopInfo, desc?: string): ToolCallInfo {
  return {
    id: loopName,
    name: "Agent",
    arguments: JSON.stringify({ description: desc || info.description }),
    status:
      info.status === "running"
        ? "pending"
        : info.status === "error" || info.status === "cancelled" || info.status === "awaiting_answer"
          ? info.status
          : "done",
  }
}

function resultText(result: unknown): string {
  return typeof result === "string" ? result.trim() : ""
}

type StepGroup = {
  key: string
  desc: string
  stepId: string
  stepKind: string
  status?: string
  logs: string[]
}

const LOG_PREFIX = "[workflow] "

/** 事件流 → 步骤分组:每个 step 事件开一张卡。log 行带所属步骤 id 时归到那一步
 * (并行分支的输出不按宣告顺序到达,按位置归会挂错卡);旧记录没有 id 才归到上一步。 */
export function groupWorkflowEntries(entries: readonly WorkflowRunEntry[]): {
  prelude: string[]
  groups: StepGroup[]
} {
  const prelude: string[] = []
  const groups: StepGroup[] = []
  const byStep = new Map<string, StepGroup>()
  entries.forEach((entry, index) => {
    if (entry.kind === "log") {
      const target = (entry.stepId && byStep.get(entry.stepId)) || groups[groups.length - 1]
      if (target) target.logs.push(entry.text)
      else prelude.push(entry.text)
      return
    }
    const group: StepGroup = {
      key: `step-${index}`,
      desc: entry.desc,
      stepId: entry.stepId,
      stepKind: entry.stepKind,
      status: entry.status,
      logs: [],
    }
    groups.push(group)
    if (entry.stepId) byStep.set(entry.stepId, group)
  })
  return { prelude, groups }
}

function stepStatus(group: StepGroup, runStatus: string): string | undefined {
  if (group.status) return group.status
  if (runStatus === "running") return group.stepKind === "step" && group.logs.length > 0 ? "done" : "running"
  return runStatus === "done" ? "done" : undefined
}

function StatusIcon({ status }: { status?: string }) {
  if (status === "done") return <Check size={13} className="shrink-0 text-emerald-600" aria-label="完成" />
  if (status === "running") return <Loader2 size={13} className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]" aria-label="进行中" />
  if (status === "error") return <X size={13} className="shrink-0 text-red-600" aria-label="失败" />
  if (status === "cancelled") return <CircleSlash size={13} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-label="已取消" />
  return null
}

const CONTAINER_LABEL: Record<string, string> = { parallel: "并行", choice: "条件", end: "结束" }

const EMPTY_OUTPUT_LOG_RE = /输出[:：]\s*[（(]空[)）]\s*$/
const TERMINATOR_LOG_RE = /^(?:结束流程|条件不满足[,，]结束流程\([^)]*\))$/

function meaningfulLogs(logs: string[]): string[] {
  return logs.filter(
    (log) =>
      log.trim() && !EMPTY_OUTPUT_LOG_RE.test(log.trim()) && !TERMINATOR_LOG_RE.test(log.trim()),
  )
}

function LogLines({ logs }: { logs: string[] }) {
  if (logs.length === 0) return null
  return (
    <div className="flex flex-col gap-0.5">
      {logs.map((log, index) => (
        <div
          key={index}
          className="whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.5] text-[hsl(var(--muted-foreground))]"
        >
          {log}
        </div>
      ))}
    </div>
  )
}

const REF_TOKEN_RE = /\{\{([a-z][a-z0-9_]{0,31})\}\}/g

type RefInfo = { label: string; value: string }

function lastAssistantText(messages: ChatMessage[], loopName: string): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if ((message.loop_name ?? "root") !== loopName || message.role !== "assistant") continue
    const content = message.content
    const text =
      typeof content === "string"
        ? content
        : content
            .map((part) => ("text" in part && typeof part.text === "string" ? part.text : ""))
            .join("")
    if (text.trim()) return text.trim()
  }
  return ""
}

function RefTokenText({ text, refs }: { text: string; refs: Map<string, RefInfo> }) {
  const parts: ReactNode[] = []
  let cursor = 0
  const re = new RegExp(REF_TOKEN_RE.source, "g")
  for (;;) {
    const match = re.exec(text)
    if (!match) break
    if (match.index > cursor) parts.push(text.slice(cursor, match.index))
    const id = match[1]
    const info = refs.get(id)
    parts.push(
      <span
        key={`${id}-${match.index}`}
        title={info?.value ? info.value.slice(0, 300) : "尚无输出"}
        className="mx-0.5 inline-flex max-w-[160px] items-center gap-0.5 truncate rounded-full border border-teal-500/40 bg-teal-500/10 px-1.5 py-px align-middle text-[11px] font-medium text-teal-500"
      >
        ▶ {info?.label || id}
      </span>,
    )
    cursor = match.index + match[0].length
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return <>{parts}</>
}

/**
 * 「固定流程」块:一次 workflow:run(跑某个技能的 flows/*.yaml)的执行呈现——每个步骤
 * 一张卡顺序铺开(agent 步骤=完整子智能体卡,命令/条件步骤=描述+输出的小卡),头部可整体折叠。
 * 渲染在触发它的回合的「执行过程」折叠区里,和普通技能的工具调用同一个位置。
 */
export function WorkflowRunBlock({ toolCall, sessionId }: Props) {
  const run = useSessionState(sessionId, (state) => state.workflowRuns[toolCall.id])
  const agentLoops = useSessionState(sessionId, (state) => state.agentLoops)
  const sessionMessages = useSessionState(sessionId, (state) => state.messages)
  const [collapsed, setCollapsed] = useState(false)

  const stepLoops = useMemo(
    () =>
      Object.entries(agentLoops)
        .filter(([, info]) => info.workflowRunId === toolCall.id)
        .map(([loopName, info]) => ({ loopName, info })),
    [agentLoops, toolCall.id],
  )

  const output = resultText(toolCall.result)
  const { prelude, groups } = useMemo(() => groupWorkflowEntries(run?.entries ?? EMPTY_ENTRIES), [run?.entries])

  const { groupLoops, leftoverLoops } = useMemo(() => {
    const remaining = [...stepLoops]
    const assigned = groups.map((group) => {
      if (group.stepKind !== "agent") return null
      const index = remaining.findIndex(
        (candidate) => candidate.info.description === (group.desc || group.stepId),
      )
      return index >= 0 ? remaining.splice(index, 1)[0] : null
    })
    groups.forEach((group, i) => {
      if (assigned[i] || group.stepKind !== "agent" || remaining.length === 0) return
      assigned[i] = remaining.shift() ?? null
    })
    return { groupLoops: assigned, leftoverLoops: remaining }
  }, [groups, stepLoops])

  const refInfos = useMemo(() => {
    const map = new Map<string, RefInfo>()
    try {
      const parsed = JSON.parse(toolCall.arguments)?.inputs
      if (parsed && typeof parsed === "object") {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          map.set(key, { label: key, value: value == null ? "" : String(value) })
        }
      }
    } catch {
    }
    groups.forEach((group, index) => {
      if (!group.stepId) return
      const label = group.desc.replace(new RegExp(REF_TOKEN_RE.source, "g"), "…").trim().slice(0, 12)
      const loop = groupLoops[index]
      const value = loop
        ? lastAssistantText(sessionMessages, loop.loopName)
        : meaningfulLogs(group.logs).join("\n")
      map.set(group.stepId, { label: label || group.stepId, value })
    })
    return map
  }, [toolCall.arguments, groups, groupLoops, sessionMessages])
  const renderRefText = (text: string) => <RefTokenText text={text} refs={refInfos} />

  const finalOutput = useMemo(
    () =>
      output
        .split("\n")
        .filter((line) => !line.startsWith(LOG_PREFIX))
        .join("\n")
        .trim(),
    [output],
  )

  const status = run?.status ?? "running"
  const running = status === "running"
  const stepCount = groups.length || stepLoops.length
  // 技能列表接口只对会话主人开放:分享页(share:<token>)和只读查看者不查,标题保留 id
  const viewerRole = useSessionState(sessionId, (state) => state.viewerRole)
  const canListSkills = !sessionId.startsWith("share:") && viewerRole !== "viewer"
  const { data: sessionSkills = NO_SKILLS } = useSessionSkills(canListSkills ? sessionId : null)
  const title = workflowTitle(run?.name || "技能", toolCall.arguments, sessionSkills)

  const statusSummary = running
    ? `进行中 · ${stepCount} 步`
    : status === "error"
      ? `失败 · ${stepCount} 步`
      : status === "cancelled"
        ? `已取消 · ${stepCount} 步`
        : `已完成 · ${stepCount} 步`

  const hasStepContent = groups.length > 0 || stepLoops.length > 0

  return (
    <div className="msg-animate overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]/50">
      <button
        type="button"
        onClick={() => setCollapsed((value) => !value)}
        aria-expanded={!collapsed}
        className="flex w-full items-center gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--primary)/0.06)] px-4 py-2.5 text-left transition-colors hover:bg-[hsl(var(--primary)/0.1)] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
      >
        <Zap size={15} className="shrink-0 text-violet-600" />
        <span className="min-w-0 truncate text-sm font-semibold text-[hsl(var(--foreground))]">
          固定流程 · {title}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-xs text-[hsl(var(--muted-foreground))]">
          {running ? <Loader2 size={12} className="animate-spin" /> : null}
          {statusSummary}
        </span>
        <ChevronRight
          size={15}
          className={cn(
            "shrink-0 text-[hsl(var(--muted-foreground))] transition-transform",
            !collapsed && "rotate-90",
          )}
        />
      </button>
      {!collapsed && (
        <div className="flex flex-col gap-2 p-3">
          <LogLines logs={meaningfulLogs(prelude)} />
          {groups.map((group, index) => {
            const loop = groupLoops[index]
            const logs = meaningfulLogs(group.logs)
            if (loop) {
              return (
                <div key={group.key} className="flex flex-col gap-1">
                  <AgentLoopBlock
                    toolCall={synthToolCall(loop.loopName, loop.info, group.desc)}
                    sessionId={sessionId}
                    defaultExpanded
                    renderDescription={renderRefText}
                  />
                  <LogLines logs={logs} />
                </div>
              )
            }
            const container = CONTAINER_LABEL[group.stepKind]
            return (
              <div
                key={group.key}
                className={cn(
                  "rounded-lg px-3 py-2",
                  container
                    ? "border border-dashed border-violet-400/50 bg-violet-500/5"
                    : "border border-[hsl(var(--border))] bg-[hsl(var(--card))]",
                )}
              >
                <div className="flex items-center gap-1.5 text-sm text-[hsl(var(--foreground))]">
                  <StatusIcon status={stepStatus(group, status)} />
                  {container ? (
                    <span className="text-[11px] font-semibold text-violet-600">{container}</span>
                  ) : null}
                  <span className="min-w-0 truncate">{renderRefText(group.desc || group.stepId)}</span>
                </div>
                <LogLines logs={logs} />
              </div>
            )
          })}
          {leftoverLoops.map((step) => (
            <AgentLoopBlock
              key={step.loopName}
              toolCall={synthToolCall(step.loopName, step.info)}
              sessionId={sessionId}
              defaultExpanded
              renderDescription={renderRefText}
            />
          ))}
          {((!hasStepContent && output) || (status === "error" && output)) && (
            <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-[hsl(var(--border))] px-3 py-2 font-mono text-[11px] leading-[1.5] text-[hsl(var(--muted-foreground))]">
              {output}
            </pre>
          )}
          {status === "done" && hasStepContent && finalOutput && (
            <details className="rounded-lg border border-[hsl(var(--border))] px-3 py-2">
              <summary className="cursor-pointer select-none text-xs text-[hsl(var(--muted-foreground))]">
                最终输出
              </summary>
              <pre className="mt-1.5 max-h-48 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.5] text-[hsl(var(--muted-foreground))]">
                {finalOutput}
              </pre>
            </details>
          )}
          {status === "done" && hasStepContent && (
            <div className="py-0.5 text-center text-[11px] text-[hsl(var(--muted-foreground))]">
              ⏹ 流程到此结束
            </div>
          )}
        </div>
      )}
    </div>
  )
}
