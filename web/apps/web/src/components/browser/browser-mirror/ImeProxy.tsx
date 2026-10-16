import type { RefObject } from "react"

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
        if (!composingRef.current) onFlush()
      }}
      onBlur={() => {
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
