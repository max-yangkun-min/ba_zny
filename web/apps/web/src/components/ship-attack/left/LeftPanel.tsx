import { deriveDeprecateEntryIds, type ChatSendOptions, type MessageContent, type RuntimeEvent, sessionsApi, useChat, useChatStore, useRuntimeStore, useSessionStore } from "@/agent"
import {
  ChatInput,
  CurrentPlanPanel,
  type FileComposerAttachment,
} from "@/agent/components/chat"
import { ChevronDown, ChevronUp, Clock, Maximize2, MessageSquare, Plus } from "lucide-react"
import { useCallback, useState } from "react"
import { SteppedMessageView } from "../center/SteppedMessageView"
import { useChatDraftStore } from "../chat-draft-store"
import { useMessageStepMap } from "../hooks/use-message-step-map"
import { useSessionSkillMeta } from "../hooks/use-session-skill-meta"
import { useShipAttackSend } from "../hooks/use-ship-attack-send"
import { ParallelLaunchButton } from "../parallel/ParallelLaunchButton"
import { useQuoteDraftStore } from "../quote/quote-store"
import { QuoteChipList } from "../quote/QuoteChipList"
import { useShipAttackStore } from "../store"
import { HorizontalStepBar } from "./HorizontalStepBar"
import { ResultList } from "./ResultList"

const EMPTY_EVENTS: RuntimeEvent[] = []
const EMPTY_ATTACHMENTS: FileComposerAttachment[] = []
const STATUS_LABELS: Record<string, string> = {
  info: "信息",
  running: "运行中",
  done: "完成",
  error: "错误",
}

interface LeftPanelProps {
  onEnterFullscreen?: () => void
}

export function LeftPanel({ onEnterFullscreen }: LeftPanelProps = {}) {
  const {
    sessionId,
    draftKey,
    mode,
    toggleMode,
    handleSend,
    ensureSessionForUpload,
    isStreaming,
    stop,
  } = useShipAttackSend()
  const effectiveSessionId = sessionId ?? ""
  const { messages, send } = useChat(effectiveSessionId)
  const isCompacting = useChatStore((s) =>
    sessionId
      ? s.activeCompactions[sessionId] != null || s.pendingCompactions[sessionId] === true
      : false,
  )

  const [resultListCollapsed, setResultListCollapsed] = useState(false)

  const steps = useShipAttackStore((s) => s.steps)
  const stepRanges = useMessageStepMap(messages, steps)
  // 当主 skill 快照声明了 stages 时，新的中栏 StageStepBar 接管展示，左栏旧条隐藏
  const { snapshot } = useSessionSkillMeta()
  const hasStages = (snapshot?.stages?.length ?? 0) > 0

  const session = useSessionStore((s) =>
    sessionId ? s.sessions.find((ss) => ss.id === sessionId) : undefined,
  )
  const events = useRuntimeStore((s) =>
    sessionId ? (s.events[sessionId] ?? EMPTY_EVENTS) : EMPTY_EVENTS,
  )
  const latestEvent = events[events.length - 1]

  // Draft/attachments 共享：R3.8 跨三栏 ↔ 全屏一致。
  // `draftKey` 由 useShipAttackSend 统一管理（避免在 createSession 过程中跳变）。
  const draftValue = useChatDraftStore((s) => s.drafts[draftKey] ?? "")
  const attachmentsValue = useChatDraftStore(
    (s) => s.attachments[draftKey] ?? EMPTY_ATTACHMENTS,
  )
  const setDraft = useChatDraftStore((s) => s.setDraft)
  const setAttachments = useChatDraftStore((s) => s.setAttachments)
  const setDraftValue = useCallback(
    (value: string) => setDraft(draftKey, value),
    [setDraft, draftKey],
  )
  const setAttachmentsValue = useCallback(
    (value: FileComposerAttachment[]) => setAttachments(draftKey, value),
    [setAttachments, draftKey],
  )

  // R5 whatif wrapper：发送前检查 quote-store 里是否挂了引用 chip，非空就包装
  // 成 whatif extras 传给 handleSend；同时本地标记 rerunningSteps 以启动视觉态。
  // 发送后清空 session 的 quote drafts。
  const markRerunning = useShipAttackStore((s) => s.markRerunning)
  const handleSendWithWhatif = useCallback(
    async (message: MessageContent, options?: ChatSendOptions) => {
      const targetSessionIdHint = options?.targetSessionId
      const sid = targetSessionIdHint ?? sessionId
      const quotes = sid ? useQuoteDraftStore.getState().drafts[sid] : undefined
      if (!quotes || quotes.length === 0) {
        return handleSend(message, options)
      }
      const fromStep = Math.min(...quotes.map((q) => q.step_number))
      const lastStep = steps.length > 0 ? steps[steps.length - 1].stepNumber : fromStep
      const deprecateEntryIds = deriveDeprecateEntryIds(stepRanges, messages, fromStep)
      const accepted = await handleSend(message, {
        ...options,
        whatif: {
          from_step: fromStep,
          quotes: quotes.map((q) => ({ ...q })),
          deprecate_entry_ids: deprecateEntryIds,
        },
      })
      if (accepted) markRerunning(fromStep, lastStep)
      if (accepted && sid) useQuoteDraftStore.getState().clear(sid)
      return accepted
    },
    [handleSend, markRerunning, messages, sessionId, stepRanges, steps],
  )

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Session list — collapsible */}
      <div className="flex-shrink-0 border-b border-[hsl(var(--border))] bg-secondary/30">
        <div className="flex items-center justify-between gap-2 border-b border-[hsl(var(--border))] bg-background px-4 py-3">
          <div className="flex items-center gap-2">
            <h3 className="font-semibold text-sm">成果表</h3>
            <button
              type="button"
              onClick={() => setResultListCollapsed(!resultListCollapsed)}
              className={
                "flex h-5 w-5 items-center justify-center rounded-md " +
                "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] " +
                "hover:text-[hsl(var(--foreground))]"
              }
            >
              {resultListCollapsed ? (
                <ChevronDown className="w-3 h-3" />
              ) : (
                <ChevronUp className="w-3 h-3" />
              )}
            </button>
          </div>
          <div className="flex items-center gap-1.5">
            <NewSessionButton />
            <ParallelLaunchButton variant="single" />
            <ParallelLaunchButton variant="parallel" />
          </div>
        </div>
        {!resultListCollapsed && (
          <div className="max-h-[200px] overflow-auto px-4 pb-4 pt-2">
            <div className="space-y-2 pr-2">
              <ResultList />
            </div>
          </div>
        )}
      </div>

      {/* Section title */}
      <div className="flex-shrink-0 border-b border-[hsl(var(--border))]">
        <div className="flex items-center justify-between gap-2 bg-background px-4 py-3">
          <h3 className="font-semibold text-sm">对话窗</h3>
          {onEnterFullscreen && (
            <button
              type="button"
              onClick={onEnterFullscreen}
              title="全屏"
              className="flex h-6 w-6 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            >
              <Maximize2 size={14} />
            </button>
          )}
        </div>
      </div>

      {/* Stepped message view — flex-1, scrollable (only in executing mode) */}
      {mode === "executing" && sessionId ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <SteppedMessageView
            sessionId={sessionId}
            messages={messages}
            stepRanges={stepRanges}
            steps={steps}
            isStreaming={isStreaming}
            onAnswer={(msg, toolCallId, answerData) =>
              send(msg, mode, { tool_call_id: toolCallId, ...answerData })
            }
            sessionStatus={session?.status}
          />
        </div>
      ) : (
        <PanelEmptyState hasSession={sessionId != null} hasSteps={steps.length > 0} />
      )}

      {/* Horizontal step bar — only when skill doesn't declare stages
          (otherwise the new StageStepBar in CenterPanel takes over) */}
      {steps.length > 0 && !hasStages && (
        <div className="flex-shrink-0 border-t border-[hsl(var(--border))]">
          <HorizontalStepBar />
        </div>
      )}

      {/* Status bar */}
      {latestEvent && (
        <div className="flex-shrink-0 border-t border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5">
          <div className="flex items-center gap-2 text-[11px]">
            <span className="shrink-0 rounded-full bg-[hsl(var(--accent))] px-1.5 py-0.5 text-[hsl(var(--muted-foreground))]">
              {STATUS_LABELS[latestEvent.status] ?? latestEvent.status}
            </span>
            <span className="truncate font-medium text-[hsl(var(--foreground))]">
              {latestEvent.title}
            </span>
          </div>
        </div>
      )}

      {/* Chat input */}
      <div className="flex-shrink-0 border-t border-[hsl(var(--border))]">
        <ChatInput
          onSend={handleSendWithWhatif}
          onStop={stop}
          isStreaming={isStreaming}
          isCompacting={isCompacting}
          mode={mode}
          onToggleMode={toggleMode}
          ensureSession={ensureSessionForUpload}
          externalDraft={{ value: draftValue, setValue: setDraftValue }}
          externalAttachments={{
            value: attachmentsValue,
            setValue: setAttachmentsValue,
          }}
          planPanel={
            sessionId ? (
              <CurrentPlanPanel
                sessionId={sessionId}
                className="border-b border-[hsl(var(--border))] px-4"
              />
            ) : null
          }
          slotAboveTextarea={sessionId ? <QuoteChipList sessionId={sessionId} /> : null}
        />
      </div>
    </div>
  )
}

function PanelEmptyState({
  hasSession,
  hasSteps,
}: {
  hasSession: boolean
  hasSteps: boolean
}) {
  const waiting = hasSession && !hasSteps
  const Icon = waiting ? Clock : MessageSquare
  const title = !hasSession
    ? "发送首条消息后创建会话"
    : waiting
      ? "等待执行流程"
      : "规划阶段暂不显示执行消息"
  const description = !hasSession
    ? "新会话准备完成后，这里会展示按步骤组织的执行内容。"
    : waiting
      ? "确认计划并切换到执行后，这里会按步骤展示回答与工具产出。"
      : "切换到执行模式后，这里会按步骤展示回答与工具产出。"

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6">
      <div className="max-w-xs rounded-2xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card))] px-6 py-8 text-center">
        <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">
          <Icon size={20} />
        </div>
        <p className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</p>
        <p className="mt-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">{description}</p>
      </div>
    </div>
  )
}

/**
 * ship-attack v2 PR7：成果表标题栏的"新建 session"按钮。
 *
 * 行为（requirements R5.4）：点击后立即创建一个空骨架的 ship-attack session
 * （template_id="ship_attack"、不传 primary_skill_id），切换到该 session 的
 * 三栏视图（中栏/右栏空骨架、左栏空对话窗）。skill 绑定由后端在用户通过
 * `/` 斜杠或意图识别触发首个 skill 工具时自动完成（PR2）。
 *
 * 可见性：Chromium 146 snap 上按钮必须正常渲染——样式用原生 button + tailwind
 * 基础类，不依赖任何需要新 API 的 CSS 特性。
 */
function NewSessionButton() {
  const [busy, setBusy] = useState(false)

  const handleClick = useCallback(async () => {
    if (busy) return
    setBusy(true)
    try {
      const { session_id } = await sessionsApi.createSession("", "ship_attack", null)
      const now = new Date().toISOString()
      const store = useSessionStore.getState()
      store.registerCreatedSession({
        id: session_id,
        intent: "",
        status: "created",
        created_at: now,
        updated_at: now,
        template_id: "ship_attack",
        primary_skill_id: null,
        bound_skill_id: null,
      })
      store.setActiveSession(session_id)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      alert(`创建会话失败: ${reason}`)
    } finally {
      setBusy(false)
    }
  }, [busy])

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={busy}
      title="新建 ship-attack 会话"
      className="inline-flex h-7 items-center gap-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 text-xs text-[hsl(var(--foreground))] transition-colors hover:border-[hsl(var(--ring)/0.5)] hover:bg-[hsl(var(--accent))] disabled:opacity-60"
    >
      <Plus size={12} />
      <span>新建 session</span>
    </button>
  )
}
