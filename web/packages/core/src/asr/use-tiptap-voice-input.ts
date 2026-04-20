import type { Editor as TiptapEditor } from "@tiptap/react"
import { useCallback, useEffect, useEffectEvent, useRef } from "react"
import { useVoiceInput, type VoiceInputStatus } from "./use-voice-input"

export interface UseTiptapVoiceInputOptions {
  /** Tiptap editor ref；null 时 voice 回调会静默丢弃 */
  editorRef: { current: TiptapEditor | null }
  /** AudioWorklet processor 文件 URL */
  workletUrl: string
  /** 外部可选回调：识别错误时拿 message */
  onError?: (message: string) => void
}

export interface UseTiptapVoiceInputResult {
  status: VoiceInputStatus
  isRecording: boolean
  error: string | null
  toggle: () => void
  stop: () => Promise<void>
}

/**
 * Tiptap 编辑器里的语音输入集成：
 * - partial 段用 `insertContentAt({from,to}, text)` 替换一个可变 range
 * - final 段落定后把 range 推进到末尾，下一段重新起
 * - 录音期间调用 `editor.setEditable(false)` 锁定键盘输入
 */
export function useTiptapVoiceInput(
  options: UseTiptapVoiceInputOptions,
): UseTiptapVoiceInputResult {
  const { editorRef, workletUrl, onError } = options
  const partialRangeRef = useRef<{ from: number; to: number } | null>(null)

  const handlePartial = useEffectEvent((text: string) => {
    const ed = editorRef.current
    if (!ed) return
    let range = partialRangeRef.current
    if (!range) {
      const pos = ed.state.selection.from
      range = { from: pos, to: pos }
      partialRangeRef.current = range
    }
    const { from, to } = range
    if (text) {
      ed.chain().insertContentAt({ from, to }, text).run()
      partialRangeRef.current = { from, to: from + text.length }
    } else if (to > from) {
      ed.chain().deleteRange({ from, to }).run()
      partialRangeRef.current = { from, to: from }
    }
  })

  const handleFinal = useEffectEvent((text: string) => {
    const ed = editorRef.current
    if (!ed || !text) return
    const range = partialRangeRef.current
    if (range) {
      ed.chain().insertContentAt({ from: range.from, to: range.to }, text).run()
      const newEnd = range.from + text.length
      partialRangeRef.current = { from: newEnd, to: newEnd }
    } else {
      ed.chain().focus("end").insertContent(text).run()
    }
  })

  const handleError = useEffectEvent((message: string) => {
    partialRangeRef.current = null
    onError?.(message)
  })

  const voice = useVoiceInput({
    workletUrl,
    onPartial: handlePartial,
    onFinal: handleFinal,
    onError: handleError,
  })

  const isRecording = voice.status === "recording"

  // 录音中锁定编辑器
  useEffect(() => {
    const ed = editorRef.current
    if (!ed) return
    ed.setEditable(!isRecording)
  }, [isRecording, editorRef])

  // 回到 idle/error 时清掉 range 游标
  useEffect(() => {
    if (voice.status === "idle" || voice.status === "error") {
      partialRangeRef.current = null
    }
  }, [voice.status])

  const toggle = useCallback(() => {
    if (voice.status === "recording") {
      void voice.stop()
    } else {
      void voice.start()
    }
  }, [voice])

  return {
    status: voice.status,
    isRecording,
    error: voice.error,
    toggle,
    stop: voice.stop,
  }
}
