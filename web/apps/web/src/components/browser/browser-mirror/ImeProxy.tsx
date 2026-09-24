import type { RefObject } from "react"

// 视觉隐藏的 textarea：承接焦点与输入法（IME）组合过程，组合结束后由 onFlush 把整段
// 文本发往远端。定位在最近一次点击处，让候选词窗口出现在输入位置附近。
export function ImeProxy({
  inputRef,
  composingRef,
  position,
  onFlush,
}: {
  inputRef: RefObject<HTMLTextAreaElement | null>
  composingRef: RefObject<boolean>
  position: { x: number; y: number }
  onFlush: () => void
}) {
  return (
    <textarea
      ref={inputRef}
      aria-label="键盘输入代理（承接输入法组合）"
      tabIndex={-1}
      autoCapitalize="off"
      autoCorrect="off"
      spellCheck={false}
      onCompositionStart={() => {
        composingRef.current = true
      }}
      onCompositionEnd={() => {
        composingRef.current = false
        onFlush()
      }}
      onInput={() => {
        // 组合中的中间态（isComposing 的 input 事件）不发；只有非组合插入
        //（如 macOS 长按选音标）才在这里落地。
        if (!composingRef.current) onFlush()
      }}
      onBlur={() => {
        // 失焦时丢弃半截组合，避免残留拼音在下次聚焦时被误发到远端。
        composingRef.current = false
        if (inputRef.current) inputRef.current.value = ""
      }}
      style={{
        position: "absolute",
        left: position.x,
        top: position.y,
        width: 2,
        height: 2,
        opacity: 0,
        padding: 0,
        border: "none",
        outline: "none",
        resize: "none",
        overflow: "hidden",
        background: "transparent",
        caretColor: "transparent",
        pointerEvents: "none",
      }}
    />
  )
}
