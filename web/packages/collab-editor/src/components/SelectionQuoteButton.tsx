import { useEffect, useEffectEvent, useState } from "react"
import type { SelectionQuoteButtonProps } from "../types"

type SelectionState = {
  text: string
  top: number
  left: number
}

function getSelectionState(root: HTMLElement): SelectionState | null {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return null
  }

  const anchorNode = selection.anchorNode
  const focusNode = selection.focusNode
  if (!anchorNode || !focusNode) {
    return null
  }

  if (!root.contains(anchorNode) || !root.contains(focusNode)) {
    return null
  }

  const text = selection.toString().trim()
  if (!text) {
    return null
  }

  const range = selection.getRangeAt(0)
  const rect = range.getBoundingClientRect()
  if (!rect || rect.width === 0 || rect.height === 0) {
    return null
  }

  const padding = 12
  const buttonOffset = 8
  const buttonWidth = 100

  return {
    text,
    top: Math.max(padding, rect.top - 40),
    left: Math.min(
      window.innerWidth - buttonWidth - padding,
      Math.max(padding, rect.right + buttonOffset),
    ),
  }
}

export function SelectionQuoteButton({
  containerRef,
  filePath,
  onQuote,
}: SelectionQuoteButtonProps) {
  const [selectionState, setSelectionState] = useState<SelectionState | null>(null)

  const updateSelection = useEffectEvent(() => {
    const root = containerRef.current
    if (!root) {
      setSelectionState(null)
      return
    }

    setSelectionState(getSelectionState(root))
  })

  useEffect(() => {
    document.addEventListener("selectionchange", updateSelection)
    window.addEventListener("mouseup", updateSelection)
    window.addEventListener("keyup", updateSelection)
    window.addEventListener("scroll", updateSelection, true)
    window.addEventListener("resize", updateSelection)

    return () => {
      document.removeEventListener("selectionchange", updateSelection)
      window.removeEventListener("mouseup", updateSelection)
      window.removeEventListener("keyup", updateSelection)
      window.removeEventListener("scroll", updateSelection, true)
      window.removeEventListener("resize", updateSelection)
    }
  }, [updateSelection])

  if (!selectionState) {
    return null
  }

  return (
    <button
      type="button"
      onMouseDown={(event) => {
        event.preventDefault()
        event.stopPropagation()
      }}
      onClick={() => {
        onQuote({
          text: selectionState.text,
          filePath,
        })
        setSelectionState(null)
        window.getSelection()?.removeAllRanges()
      }}
      className="fixed z-50 inline-flex items-center gap-1 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))]/95 px-2.5 py-1.5 text-xs font-medium text-[hsl(var(--foreground))] shadow-lg backdrop-blur transition hover:bg-[hsl(var(--background))]"
      style={{
        top: selectionState.top,
        left: selectionState.left,
      }}
      aria-label="引用到输入框"
      title="引用到输入框"
    >
      引用到输入框
    </button>
  )
}
