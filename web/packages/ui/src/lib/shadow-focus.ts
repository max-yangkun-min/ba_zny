import type { KeyboardEvent } from "react"

const TABBABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",")

/**
 * Shadow DOM 里补上模态弹层的 Tab 循环。
 *
 * Radix 的 FocusScope 用 `document.activeElement` 判断焦点是不是停在首尾元素上；在 Shadow DOM
 * 里它永远是宿主元素，判断落空，焦点会从最后一个控件 Tab 出弹窗、落到宿主页面上。这里用
 * shadow root 自己的 activeElement 做同样的判断。普通页面直接返回，交给 Radix。
 */
export function loopTabInShadowRoot(event: KeyboardEvent<HTMLElement>): void {
  if (event.defaultPrevented || event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return
  const container = event.currentTarget
  const root = container.getRootNode()
  if (!(root instanceof ShadowRoot)) return
  const tabbables = Array.from(container.querySelectorAll<HTMLElement>(TABBABLE)).filter(
    (element) => element.getClientRects().length > 0,
  )
  const first = tabbables[0]
  const last = tabbables[tabbables.length - 1]
  if (!first || !last) {
    event.preventDefault()
    return
  }
  const active = root.activeElement
  if (!event.shiftKey && active === last) {
    event.preventDefault()
    first.focus()
  } else if (event.shiftKey && (active === first || active === container)) {
    event.preventDefault()
    last.focus()
  }
}
