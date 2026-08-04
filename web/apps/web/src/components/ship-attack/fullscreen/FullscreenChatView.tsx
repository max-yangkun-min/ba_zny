import { deriveDeprecateEntryIds, type ChatSendOptions, type MessageContent, useChat, useChatStore, useSessionStore } from "@/agent"
import {
  ChatInput,
  CurrentPlanPanel,
  type FileComposerAttachment,
} from "@/agent/components/chat"
import { ArrowLeft, MessageSquare } from "lucide-react"
import { useCallback } from "react"
import { useChatDraftStore } from "../chat-draft-store"
import { useMessageStepMap } from "../hooks/use-message-step-map"
import { useShipAttackSend } from "../hooks/use-ship-attack-send"
import { useQuoteDraftStore } from "../quote/quote-store"
import { QuoteChipList } from "../quote/QuoteChipList"
import { useShipAttackStore } from "../store"
import { StageStepBarCompact } from "../stage-bar/StageStepBarCompact"
import { useFontScaleStore } from "./font-scale-store"
import { FontScaleControl } from "./FontScaleControl"
import { FullscreenSteppedView } from "./FullscreenSteppedView"

const EMPTY_ATTACHMENTS: FileComposerAttachment[] = []

interface Props {
  onExit: () => void
}

/**
 * 对话窗全屏视图（R3）。
 *
 * 通过 CSS display 显隐挂载在 ShipAttackShell 中，和三栏共存 DOM，**不用条件
 * 渲染**——这样 SteppedMessageView 的滚动位置和流式 state 不会因切换而重置
 * （R3.6）。
 *
 * ChatInput 的草稿/附件通过 `useChatDraftStore` 与左栏 LeftPanel 共享（R3.8）。
 */
export function FullscreenChatView({ onExit }: Props) {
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

  const steps = useShipAttackStore((s) => s.steps)
  const stepRanges = useMessageStepMap(messages, steps)
  const session = useSessionStore((s) =>
    sessionId ? s.sessions.find((ss) => ss.id === sessionId) : undefined,
  )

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

  // R5 whatif wrapper（同 LeftPanel，保持两个入口行为一致）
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

  const fontScale = useFontScaleStore((s) => s.scale)

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[hsl(var(--background))]">
      {/* 顶栏：返回键 + 标题 + 字号调节 */}
      <div className="flex-shrink-0 border-b border-[hsl(var(--border))] bg-background">
        <div className="mx-auto flex max-w-4xl items-center gap-3 px-4 py-3">
          <button
            type="button"
            onClick={onExit}
            className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            <ArrowLeft size={14} />
            <span>返回三栏</span>
          </button>
          <div className="h-5 w-px bg-[hsl(var(--border))]" />
          <h3 className="font-semibold text-sm">对话窗 · 全屏</h3>
          <div className="flex-1" />
          <FontScaleControl />
        </div>
      </div>

      {/* 阶段+步骤进度条（缩略版，不缩放） */}
      <div className="flex-shrink-0">
        <StageStepBarCompact />
      </div>

      {/* 消息 + 卡片区（跟随字号缩放。用 zoom 而非 em，因为 Tailwind 的
          text-xs/sm/base 单位是 rem，相对根节点而不是父级。zoom 会连布局
          一起按比例放大，视觉效果更贴合"字号调节"的直觉）。 */}
      {mode === "executing" && sessionId ? (
        <div
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
          style={{ zoom: fontScale }}
        >
          <FullscreenSteppedView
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
        <div className="flex min-h-0 flex-1 items-center justify-center px-6">
          <div className="max-w-sm rounded-2xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card))] px-8 py-10 text-center">
            <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">
              <MessageSquare size={20} />
            </div>
            <p className="text-sm font-medium text-[hsl(var(--foreground))]">
              {sessionId ? "规划阶段暂不显示执行消息" : "请先选择或创建会话"}
            </p>
          </div>
        </div>
      )}

      {/* 输入区（和顶栏、主区同宽，不缩放） */}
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
          maxWidthClassName="max-w-4xl"
        />
      </div>
    </div>
  )
}
