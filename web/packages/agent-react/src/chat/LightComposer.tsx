import { useEffect, useState } from "react"
import { ChatInput } from "../components/ChatInput"
import type { ComposerProps } from "./customization"
import { useSessionHandle } from "./runtime/session-source"

/**
 * 轻输入（SDK 与 `<blade-chat>` 的默认输入框）：纯文本 textarea，不带富文本编辑、提及、`/` 菜单、
 * 语音与模型选择。`AgentSession.attach()` / `insertText()`（页面协作、跟进建议、MCP 应用消息）
 * 都落进这里的文本。
 */
export function LightComposer({
  sessionId,
  onSend,
  onStop,
  isStreaming,
  isStopping,
  queueWhileRunning,
  mergesWithPanelAbove,
  planPanel,
  placeholderText,
  className,
  innerClassName,
  maxWidthClassName,
  initialDraft,
  initialDraftKey,
}: ComposerProps) {
  const session = useSessionHandle(sessionId)
  const [value, setValue] = useState(initialDraft ?? "")
  const [draftKey, setDraftKey] = useState(initialDraftKey)
  if (draftKey !== initialDraftKey) {
    setDraftKey(initialDraftKey)
    if (initialDraft) setValue(initialDraft)
  }

  // 与会话双向同步：页面把业务数据（如地图选中的点位）塞进输入框，随下一条消息发给智能体
  useEffect(() => {
    if (!session) return
    const offAttach = session.on("attachRequested", ({ label, content }) => {
      setValue((prev) => `${prev ? `${prev}\n\n` : ""}[${label}]\n${content}`)
    })
    const offInsert = session.on("insertTextRequested", ({ text }) => {
      // 另起一段的插入（跟进建议）在空输入框里不留前导空行
      setValue((prev) => (prev ? prev + text : text.replace(/^\n+/, "")))
    })
    return () => {
      offAttach()
      offInsert()
    }
  }, [session])

  return (
    <>
      {planPanel ? <div className={maxWidthClassName ? `mx-auto w-full ${maxWidthClassName}` : undefined}>{planPanel}</div> : null}
      <ChatInput
        value={value}
        onValueChange={setValue}
        onSend={(text) => onSend(text)}
        onStop={() => void onStop()}
        isStreaming={isStreaming}
        isStopping={isStopping}
        queueWhileRunning={queueWhileRunning}
        mergesWithPanelAbove={mergesWithPanelAbove}
        placeholder={placeholderText}
        className={className}
        innerClassName={innerClassName}
        queueKey={sessionId}
      />
    </>
  )
}
