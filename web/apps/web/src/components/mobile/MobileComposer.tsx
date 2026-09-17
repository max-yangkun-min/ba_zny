import type { ComposerProps } from "@/agent/components/chat/customization"
import { useAgentAppearance } from "@/agent/api/public-config"
import { ArrowUp, Square } from "lucide-react"
import { useRef, useState } from "react"

const MAX_TEXTAREA_HEIGHT = 140

export function MobileComposer({
  onSend,
  onStop,
  isStreaming,
  isStopping,
  externalDraft,
}: ComposerProps) {
  const { productName } = useAgentAppearance()
  // 有 externalDraft 时走受控（首页点场景卡填提示词）；没有时用内部 state（聊天页）。
  const [internalText, setInternalText] = useState("")
  const [isSending, setIsSending] = useState(false)
  const text = externalDraft?.value ?? internalText
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const canSend = text.trim().length > 0 && !isSending

  const setText = (value: string) => {
    if (externalDraft) {
      externalDraft.setValue(value)
    } else {
      setInternalText(value)
    }
  }

  const resizeTextarea = () => {
    const element = textareaRef.current
    if (!element) return
    element.style.height = "auto"
    element.style.height = `${Math.min(element.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`
  }

  const handleSend = async () => {
    const content = text.trim()
    if (!content || isSending) return
    setIsSending(true)
    try {
      // 与桌面端 HomeInput 一致：发送成功后才清空草稿；失败保留原文供用户直接重试。
      await onSend(content)
      setText("")
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto"
      }
    } catch {
      // 发送失败：草稿保留，错误提示由上层负责。
    } finally {
      setIsSending(false)
    }
  }

  return (
    <div
      className="shrink-0 border-t border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 pt-2"
      style={{ paddingBottom: "calc(env(safe-area-inset-bottom) + 8px)" }}
    >
      <div className="flex items-end gap-2 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-2">
        <textarea
          ref={textareaRef}
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            resizeTextarea()
          }}
          rows={1}
          aria-label="输入消息"
          placeholder={`告诉 ${productName} 你想完成什么…`}
          // text-base = 16px：低于 16px 时 iOS 聚焦会自动放大页面
          className="max-h-[140px] min-h-11 flex-1 resize-none bg-transparent px-1 py-2 text-base leading-6 text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))]"
        />
        {isStreaming ? (
          <button
            type="button"
            aria-label="停止生成"
            disabled={isStopping}
            onClick={() => onStop()}
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-[hsl(var(--secondary))] text-[hsl(var(--secondary-foreground))] disabled:opacity-50"
          >
            <Square size={16} fill="currentColor" />
          </button>
        ) : (
          <button
            type="button"
            aria-label="发送"
            disabled={!canSend}
            onClick={handleSend}
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] disabled:opacity-40"
          >
            <ArrowUp size={18} />
          </button>
        )}
      </div>
    </div>
  )
}
