import { ChevronRight, Loader2, Workflow } from "lucide-react"
import { useMemo, useState, type ReactNode } from "react"
import { cn } from "../../lib/utils"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"
import {
  type AgentLoopInfo,
  type WorkflowRunEntry,
  type WorkflowRunState,
  useChatStore,
} from "../../stores/chat-store"
import { AgentLoopBlock } from "./AgentLoopBlock"

interface Props {
  /** 触发这次运行的 workflow:run 工具调用。 */
  toolCall: ToolCallInfo
  sessionId: string
}

const EMPTY_AGENT_LOOPS: Record<string, AgentLoopInfo> = {}
const EMPTY_MESSAGES: ChatMessage[] = []

/** 工作流步骤 fork 没有真父工具调用,合成一个最小 ToolCallInfo 喂 AgentLoopBlock。
 * id 用 loopName——AgentLoopBlock 靠 info.toolCallId === toolCall.id 找回子消息,
 * 而 rebuildAgentLoops 已把工作流 loop 的 toolCallId 也设成 loopName,两边对上。
 * desc 优先用步骤组的描述(来自 wf.log 行,持久在工具结果里):fork 描述不落史,
 * 回合一结束 rebuild 就回落「工作流步骤」,标题连同 {{ref}} 胶囊一起丢——
 * 而 group.desc 在完成态/刷新后都还原得出来。 */
function synthToolCall(loopName: string, info: AgentLoopInfo, desc?: string): ToolCallInfo {
  return {
    id: loopName,
    name: "Agent",
    arguments: JSON.stringify({ description: desc || info.description }),
    // error/cancelled/awaiting_answer 原样透传:失败的步骤卡不能渲染成绿色完成态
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

/** 历史会话没有实时事件(run state 缺失),工作流名从工具参数兜底。 */
function nameFromArguments(argumentsJson: string): string {
  try {
    const name = JSON.parse(argumentsJson)?.name
    return typeof name === "string" ? name : ""
  } catch {
    return ""
  }
}

type StepGroup = {
  key: string
  desc: string
  stepId: string
  stepKind: string
  logs: string[]
}

const LOG_PREFIX = "[workflow] "
const STEP_LINE_RE = /^步骤 (\S+?):([\s\S]*)$/
const PARALLEL_SUFFIX_RE = /\(并行 \d+ 分支\)$/
const CHOICE_SUFFIX = "(条件判断)"
const AGENT_SUFFIX = "(子智能体)"

/** 实时事件不落库,刷新/历史会话从工具结果里留存的 ``[workflow] …`` 行重建
 * 步骤时间线——与后端 parse_workflow_log_line 同词表。非前缀行(最终输出/
 * traceback)不参与,由外层的输出兜底展示。 */
function entriesFromOutput(output: string): WorkflowRunEntry[] {
  const entries: WorkflowRunEntry[] = []
  for (const line of output.split("\n")) {
    if (!line.startsWith(LOG_PREFIX)) continue
    const body = line.slice(LOG_PREFIX.length)
    const match = STEP_LINE_RE.exec(body)
    if (!match) {
      entries.push({ kind: "log", text: body })
      continue
    }
    let desc = match[2]
    let stepKind = "step"
    if (desc.endsWith(AGENT_SUFFIX)) {
      stepKind = "agent"
      desc = desc.slice(0, -AGENT_SUFFIX.length)
    } else if (desc.endsWith(CHOICE_SUFFIX)) {
      stepKind = "choice"
      desc = desc.slice(0, -CHOICE_SUFFIX.length)
    } else if (PARALLEL_SUFFIX_RE.test(desc)) {
      stepKind = "parallel"
      desc = desc.replace(PARALLEL_SUFFIX_RE, "")
    }
    entries.push({ kind: "step", stepId: match[1], desc: desc.trimEnd(), stepKind })
  }
  return entries
}

/** 事件流 → 步骤分组:每个 step 事件开一张卡,其后的 log 行归并进该步。 */
function groupEntries(entries: readonly WorkflowRunEntry[]): {
  prelude: string[]
  groups: StepGroup[]
} {
  const prelude: string[] = []
  const groups: StepGroup[] = []
  entries.forEach((entry, index) => {
    if (entry.kind === "log") {
      const target = groups[groups.length - 1]
      if (target) target.logs.push(entry.text)
      else prelude.push(entry.text)
      return
    }
    groups.push({
      key: `step-${index}`,
      desc: entry.desc,
      stepId: entry.stepId,
      stepKind: entry.stepKind,
      logs: [],
    })
  })
  return { prelude, groups }
}

const EMPTY_OUTPUT_LOG_RE = /输出[:：]\s*[（(]空[)）]\s*$/
// 编译器发的两种终止行原文(flow.py):裸「结束流程」与 else_stop 的
// 「条件不满足,结束流程(sid)」。只认这两种——命令输出里正常出现「结束流程耗时
// 2 秒」这类文字不能被当成终止行整条丢掉。
const TERMINATOR_LOG_RE = /^(?:结束流程|条件不满足[,，]结束流程\([^)]*\))$/

/** 只留有信息量的日志行:空行、「└ 输出: (空)」占位、「结束流程」提示都是噪音——
 * 终止统一由块底部的「⏹ 流程到此结束」行表达,不管流程是走到 end 节点结束
 * 还是自然跑完,观感一致。 */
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

/** 某个 fork loop 的最终输出文本(引用胶囊的 tooltip 用)。 */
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

/** 把文本里的 {{ref}} 渲染成引用胶囊:label 用被引步骤的描述摘要,
 * hover 的 title 显示它的实际输出/参数值——与 bh 编辑器的胶囊视觉呼应。 */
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
 * 「工作流运行」块:一次 workflow:run 的执行呈现——每个步骤一张卡顺序铺开
 * (agent 步骤=完整子智能体卡,命令/条件步骤=描述+输出的小卡),头部可整体折叠。
 * 渲染在触发它的回合内部(思考折叠区之后、总结之前),随回合持久。
 */
export function WorkflowRunBlock({ toolCall, sessionId }: Props) {
  const run = useChatStore((state): WorkflowRunState | undefined => {
    const runs = state.workflowRuns[sessionId]
    if (!runs) return undefined
    return Object.values(runs).find((candidate) => candidate.toolCallId === toolCall.id)
  })
  const agentLoops = useChatStore((state) => state.agentLoops[sessionId] ?? EMPTY_AGENT_LOOPS)
  const sessionMessages = useChatStore((state) => state.messages[sessionId] ?? EMPTY_MESSAGES)
  const [collapsed, setCollapsed] = useState(false)

  const stepLoops = useMemo(
    () =>
      Object.entries(agentLoops)
        .filter(([, info]) => info.workflowRunId === toolCall.id)
        .map(([loopName, info]) => ({ loopName, info })),
    [agentLoops, toolCall.id],
  )

  const output = resultText(toolCall.result)
  const { prelude, groups } = useMemo(() => {
    const live = run?.entries ?? []
    return groupEntries(live.length > 0 ? live : entriesFromOutput(output))
  }, [run?.entries, output])

  // 每个 step 组配它的子智能体卡:描述匹配优先(编译器把同一 desc 同时打进
  // wf.log 行与 fork description);描述失配时(刷新后 fork 描述不落史,统一回落
  // "工作流步骤")按序兜底——但只在 kind==="agent" 的组之间(新词表带 (子智能体)
  // 后缀),command 步骤永远不会被错抢。仍配不上的 loop 统一在块尾渲染兜底。
  const { groupLoops, leftoverLoops } = useMemo(() => {
    const remaining = [...stepLoops]
    const assigned = groups.map((group) => {
      // desc 匹配也只在 agent 组里做:描述不保证唯一,command/choice 组与后面
      // 的 agent 步骤同名时会把 loop 抢走,后面的 agent 兜底救不回来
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

  // {{ref}} 胶囊的解析表:步骤 id → 描述摘要(label)+实际输出(tooltip);
  // 调用参数(inputs)→ 参数名 + 传入值。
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
      // arguments 流式中途可能不是完整 JSON,忽略即可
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

  // 成功跑完的最终输出(结果模板/命令产物):工具结果里非 [workflow] 的行。
  // 步骤卡只有 300 字预览,原文必须留一个可展开的口子,不能整个吞掉。
  const finalOutput = useMemo(
    () =>
      output
        .split("\n")
        .filter((line) => !line.startsWith(LOG_PREFIX))
        .join("\n")
        .trim(),
    [output],
  )

  const status =
    run?.status ??
    (toolCall.status === "error"
      ? "error"
      : toolCall.status === "cancelled"
        ? "cancelled"
        : toolCall.status === "pending"
          ? "running"
          : "done")
  const running = status === "running"
  const stepCount = groups.length || stepLoops.length
  const title = run?.name || nameFromArguments(toolCall.arguments) || "工作流"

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
        <Workflow size={15} className="shrink-0 text-[hsl(var(--primary))]" />
        <span className="min-w-0 truncate text-sm font-semibold text-[hsl(var(--foreground))]">
          工作流运行 · {title}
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
            // 没配到子智能体卡的步骤组:只有带真实输出时才值得占一张小卡,
            // 「条件/命令 + 输出:(空)」这类纯描述占位是噪音,整个不渲染
            if (logs.length === 0) return null
            return (
              <div
                key={group.key}
                className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2"
              >
                <div className="text-sm text-[hsl(var(--foreground))]">
                  {renderRefText(group.desc || group.stepId)}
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
            // 统一的终止行:正常跑完(不管是 end 节点还是自然走完)都有,观感一致
            <div className="py-0.5 text-center text-[11px] text-[hsl(var(--muted-foreground))]">
              ⏹ 流程到此结束
            </div>
          )}
        </div>
      )}
    </div>
  )
}
