import { useReactFlow } from "@xyflow/react"
import { type RefObject, useEffect } from "react"
import { clampPan } from "./graph"

// WASD 平移画板：W 整体上移、S 下移、A 左移、D 右移（Shift 加速）。
// rAF 逐帧平移，按住可持续平滑移动；输入框内不拦截。
// 这是画布快捷键，不是弹层的 Esc/点外关闭，所以保留 window 级键盘监听。
export function useWasdPan(
  flowWrapperRef: RefObject<HTMLDivElement | null>,
  extentRef: RefObject<[[number, number], [number, number]]>,
) {
  const { setViewport, getViewport } = useReactFlow()
  useEffect(() => {
    const pressed = new Set<string>()
    let shift = false
    let raf = 0
    const isEditable = (t: HTMLElement | null) =>
      !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)
    const tick = () => {
      if (pressed.size === 0) {
        raf = 0
        return
      }
      const speed = shift ? 20 : 10
      let dx = 0
      let dy = 0
      if (pressed.has("w")) dy -= speed
      if (pressed.has("s")) dy += speed
      if (pressed.has("a")) dx -= speed
      if (pressed.has("d")) dx += speed
      const vp = getViewport()
      const rect = flowWrapperRef.current?.getBoundingClientRect()
      const next = clampPan(vp.x + dx, vp.y + dy, vp.zoom, extentRef.current, rect)
      setViewport({ ...vp, x: next.x, y: next.y })
      raf = requestAnimationFrame(tick)
    }
    const onDown = (event: KeyboardEvent) => {
      if (isEditable(event.target as HTMLElement | null)) return
      const key = event.key.toLowerCase()
      if (key !== "w" && key !== "a" && key !== "s" && key !== "d") return
      event.preventDefault()
      shift = event.shiftKey
      pressed.add(key)
      if (!raf) raf = requestAnimationFrame(tick)
    }
    const onUp = (event: KeyboardEvent) => {
      pressed.delete(event.key.toLowerCase())
      shift = event.shiftKey
    }
    const onBlur = () => pressed.clear()
    window.addEventListener("keydown", onDown)
    window.addEventListener("keyup", onUp)
    window.addEventListener("blur", onBlur)
    return () => {
      window.removeEventListener("keydown", onDown)
      window.removeEventListener("keyup", onUp)
      window.removeEventListener("blur", onBlur)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [getViewport, setViewport, flowWrapperRef, extentRef])
}
