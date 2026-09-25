import type { Editor as TiptapEditor } from "@tiptap/react"
import { useCallback, useEffect, useRef } from "react"
import { useEffectEvent } from "../../lib/use-effect-event"
import type { VoiceInputError } from "./voice-input-support"

export type VoiceInputStatus = "idle" | "starting" | "recording" | "stopping" | "error"

export interface UseVoiceInputOptions {
  workletUrl: string
  onPartial?: (text: string) => void
  onFinal?: (text: string) => void
  onError?: (error: VoiceInputError) => void
}

export interface UseVoiceInputResult {
  status: VoiceInputStatus
  error: string | null
  /** 当前音频 RMS 幅度，0..1，仅在 recording 期间有意义，用于驱动波形动画 */
  level: number
  start: () => Promise<void>
  stop: () => Promise<void>
}

/** 语音识别（宿主注入：内置 Web 走自己的 ASR 通道）。 */
export type UseVoiceInput = (options: UseVoiceInputOptions) => UseVoiceInputResult

const IDLE_VOICE: UseVoiceInputResult = {
  status: "idle",
  error: null,
  level: 0,
  start: async () => {},
  stop: async () => {},
}
function useNoVoiceInput(): UseVoiceInputResult {
  return IDLE_VOICE
}

export interface UseTiptapVoiceInputOptions {
  /** Tiptap editor ref；null 时 voice 回调会静默丢弃 */
  editorRef: { current: TiptapEditor | null }
  /** AudioWorklet processor 文件 URL */
  workletUrl: string
  /** 外部可选回调：识别错误时拿 message */
  onError?: (error: VoiceInputError) => void
  /** 语音识别实现；不传时语音不可用（toggle 无效果）。 */
  useVoiceInput?: UseVoiceInput
}

export interface UseTiptapVoiceInputResult {
  status: VoiceInputStatus
  isRecording: boolean
  error: string | null
  /** 当前音频 RMS 幅度，0..1，仅在 recording 期间有意义，用于驱动波形动画 */
  level: number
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
  const useVoiceInput = options.useVoiceInput ?? useNoVoiceInput
  const partialRangeRef = useRef<{ from: number; to: number } | null>(null)
  // 最近一次 partial 的字符数：豆包 result_type=single 模式下每段话 VAD 结束后
  // 累积器会归零，下一段 partial 从空开始增长。只要新 partial 比上一次短，就
  // 说明跨过了句子边界：把之前的内容冻结在原位，为新句子开新 range。
  const lastPartialLenRef = useRef(0)

  const handlePartial = useEffectEvent((text: string) => {
    const ed = editorRef.current
    if (!ed) return
    let range = partialRangeRef.current
    if (range && text.length < lastPartialLenRef.current) {
      range = { from: range.to, to: range.to }
      partialRangeRef.current = range
    }
    if (!range) {
      const pos = ed.state.selection.from
      range = { from: pos, to: pos }
      partialRangeRef.current = range
    }
    const { from, to } = range
    if (text) {
      ed.chain().insertContentAt({ from, to }, text).run()
      partialRangeRef.current = { from, to: from + text.length }
      lastPartialLenRef.current = text.length
    } else if (to > from) {
      ed.chain().deleteRange({ from, to }).run()
      partialRangeRef.current = { from, to: from }
      lastPartialLenRef.current = 0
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
    lastPartialLenRef.current = 0
  })

  const handleError = useEffectEvent((error: VoiceInputError) => {
    partialRangeRef.current = null
    lastPartialLenRef.current = 0
    onError?.(error)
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
      lastPartialLenRef.current = 0
    }
  }, [voice.status])

  const toggle = useCallback(() => {
    if (voice.status === "recording" || voice.status === "starting") {
      void voice.stop()
    } else {
      void voice.start()
    }
  }, [voice])

  return {
    status: voice.status,
    isRecording,
    error: voice.error,
    level: voice.level,
    toggle,
    stop: voice.stop,
  }
}
