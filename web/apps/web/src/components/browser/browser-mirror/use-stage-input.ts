import { type RefObject, useEffect, useRef, useState } from "react"

// 画面上的输入转发：鼠标/拖选/滚轮/按键/复制粘贴/输入法组合，统一经 sendControl
// 在手动模式下才发往远端。
export function useStageInput({
  stageRef,
  imgRef,
  sizeRef,
  followPausedRef,
  send,
}: {
  stageRef: RefObject<HTMLDivElement | null>
  imgRef: RefObject<HTMLImageElement | null>
  sizeRef: RefObject<{ w: number; h: number }>
  followPausedRef: RefObject<boolean>
  send: (o: unknown) => void
}) {
  const [ripples, setRipples] = useState<{ id: number; x: number; y: number }[]>([])
  const ripIdRef = useRef(0)
  // 中文等输入法（IME）输入：普通 div 持焦时浏览器不会启动输入法组合，敲拼音只会落下
  // 原始字母。用一个视觉隐藏的 textarea 承接焦点与组合过程，组合结束后把整段文本经
  // 现有 char 消息发往远端（browserd 的 Input.insertText 支持多字符）。textarea 定位在
  // 最近一次点击处，让候选词窗口出现在输入位置附近而不是面板角落。
  const imeRef = useRef<HTMLTextAreaElement>(null)
  const composingRef = useRef(false)
  const [imePos, setImePos] = useState({ x: 8, y: 8 })
  const lastMoveRef = useRef(0)
  const dragRef = useRef({ x: 0, y: 0, active: false, moved: false })
  const wheelRef = useRef({ x: 0, y: 0, dx: 0, dy: 0, m: 0, timer: 0 as ReturnType<typeof setTimeout> | 0 })

  // 真正的交互事件（点击/拖选/滚轮/复制/粘贴/按键）只在手动模式（人已经显式点按钮
  // 接管）下转发。Agent 模式时画面是只读的"空气墙"：人在上面点/敲都不会真的作用到
  // 页面上，agent 正在操作时不会被意外打断——必须先点"手动模式"按钮才能穿透。
  // 跟 send() 分开：level/quality/emulate/ack/ping/refresh 这类协议/会话消息不受
  // 模式影响，任何时候都要正常收发。
  const sendControl = (o: unknown) => {
    if (!followPausedRef.current) return
    send(o)
  }

  const mapClientXY = (clientX: number, clientY: number) => {
    // 以 <img> 实际渲染矩形为基准：img 在 stage 里绝对定位居中（translate 居中），
    // stage 比 img 高/矮时两者左上角不重合，若用 stage 的 rect 当原点、又用 img 的
    // 尺寸算留白，点击位置会产生纵向偏移。getBoundingClientRect 拿到的是 transform
    // 之后的最终位置，正是画面元素所在矩形。img 还没挂载时退回 stage 的 rect 兜底。
    const r = imgRef.current?.getBoundingClientRect() ?? stageRef.current?.getBoundingClientRect()
    if (!r || r.width <= 0 || r.height <= 0) return { x: 0, y: 0 }
    const nw = sizeRef.current.w
    const nh = sizeRef.current.h
    // img 是 object-fit: contain：帧宽高比与元素矩形不一致时内部仍有 letterbox，
    // 先按 contain 规则算出内容区的缩放与留白，再归一化到远端帧坐标。
    const scale = Math.min(r.width / nw, r.height / nh)
    const dispW = nw * scale
    const dispH = nh * scale
    const padX = (r.width - dispW) / 2
    const padY = (r.height - dispH) / 2
    const lx = clientX - r.left
    const ly = clientY - r.top
    const fx = Math.max(0, Math.min(1, (lx - padX) / dispW))
    const fy = Math.max(0, Math.min(1, (ly - padY) / dispH))
    return { x: fx * nw, y: fy * nh }
  }
  const mapXY = (e: React.MouseEvent) => mapClientXY(e.clientX, e.clientY)

  const mods = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) =>
    (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0)

  const addRipple = (e: React.MouseEvent) => {
    const st = stageRef.current
    if (!st) return
    const r = st.getBoundingClientRect()
    const id = ++ripIdRef.current
    setRipples((rs) => [...rs, { id, x: e.clientX - r.left, y: e.clientY - r.top }])
    setTimeout(() => setRipples((rs) => rs.filter((p) => p.id !== id)), 450)
  }
  // mouseup 的坐标/修饰键读取要兼容 React 合成事件和原生 window 事件（两者结构上
  // 都有 clientX/clientY/altKey 等字段），所以用最小公分母的类型。
  type MouseLikeEvent = {
    clientX: number
    clientY: number
    altKey: boolean
    ctrlKey: boolean
    metaKey: boolean
    shiftKey: boolean
  }
  const finishMouseUp = (e: MouseLikeEvent) => {
    const pt = mapClientXY(e.clientX, e.clientY)
    sendControl({ type: "mouse", sub: "up", x: pt.x, y: pt.y, button: "left", buttons: 0, modifiers: mods(e) })
    const d = dragRef.current
    if (d.active && d.moved) sendControl({ type: "select", x1: d.x, y1: d.y, x2: pt.x, y2: pt.y })
    d.active = false
  }
  const onMouse = (sub: string) => (e: React.MouseEvent) => {
    e.preventDefault()
    if (sub === "up") {
      finishMouseUp(e)
      return
    }
    if (!followPausedRef.current) return // Agent 模式下画面只读，点击不转发也不接管
    const pt = mapXY(e)
    const st = stageRef.current
    if (st) {
      const r = st.getBoundingClientRect()
      setImePos({ x: e.clientX - r.left, y: e.clientY - r.top })
    }
    imeRef.current?.focus({ preventScroll: true })
    addRipple(e)
    dragRef.current = { x: pt.x, y: pt.y, active: true, moved: false }
    sendControl({ type: "mouse", sub, x: pt.x, y: pt.y, button: "left", buttons: 1, modifiers: mods(e) })
  }
  // 在图片区域内按下、拖到区域外再松手时，浏览器把 mouseup 派发给光标当时所在的
  // 元素而不是 img——只在 img 上挂 onMouseUp 完全收不到这个事件，远端页面收到
  // mousePressed 却永远等不到配对的 mouseReleased，滑块/拖拽类组件会一直卡在
  // "按住"状态。用 window 兜底：只在确实有一次拖拽在途（dragRef.active）时才处理，
  // 不干扰面板之外无关的 mouseup。
  // biome-ignore lint/correctness/useExhaustiveDependencies: finishMouseUp 闭包读最新 send/mapClientXY，仅挂载一次
  useEffect(() => {
    const onWindowMouseUp = (e: MouseEvent) => {
      if (!dragRef.current.active) return
      finishMouseUp(e)
    }
    window.addEventListener("mouseup", onWindowMouseUp)
    return () => window.removeEventListener("mouseup", onWindowMouseUp)
  }, [])
  const onMove = (e: React.MouseEvent) => {
    if (!followPausedRef.current) return // Agent 模式下画面只读，移动鼠标不转发
    const now = performance.now()
    if (now - lastMoveRef.current < 45) return
    lastMoveRef.current = now
    const pt = mapXY(e)
    sendControl({ type: "mouse", sub: "move", x: pt.x, y: pt.y, buttons: e.buttons, modifiers: mods(e) })
    const d = dragRef.current
    if (d.active && e.buttons & 1 && Math.abs(pt.x - d.x) + Math.abs(pt.y - d.y) > 3) {
      d.moved = true
      sendControl({ type: "select", x1: d.x, y1: d.y, x2: pt.x, y2: pt.y })
    }
  }
  const queueWheel = (x: number, y: number, deltaX: number, deltaY: number, modifiers = 0) => {
    const w = wheelRef.current
    w.x = x
    w.y = y
    w.dx += deltaX
    w.dy += deltaY
    w.m = modifiers
    if (!w.timer) {
      w.timer = setTimeout(() => {
        sendControl({ type: "wheel", x: w.x, y: w.y, deltaX: w.dx, deltaY: w.dy, modifiers: w.m })
        w.dx = 0
        w.dy = 0
        w.timer = 0
      }, 40)
    }
  }
  const onWheel = (e: React.WheelEvent) => {
    if (!followPausedRef.current) return // Agent 模式下画面只读，滚轮不转发
    const { x, y } = mapXY(e as unknown as React.MouseEvent)
    queueWheel(x, y, e.deltaX, e.deltaY, mods(e))
  }
  const copySelection = () => sendControl({ type: "copy" })
  const pasteFromClipboard = () => {
    const p = navigator.clipboard?.readText?.()
    if (!p) {
      sendControl({ type: "paste" })
      return
    }
    p.then(
      (text) => sendControl(text ? { type: "paste", text } : { type: "paste" }),
      () => sendControl({ type: "paste" }),
    )
  }
  // 组合结束（或非组合的文本插入，如 macOS 长按选音标）后，把 textarea 里攒出的整段
  // 文本一次发往远端。组合中的退格/选词等按键都由输入法在本地消费，不会到这里。
  const flushIme = () => {
    const ta = imeRef.current
    if (!ta || !ta.value) return
    sendControl({ type: "key", sub: "char", text: ta.value })
    ta.value = ""
  }
  const onKey = (e: React.KeyboardEvent) => {
    if (!followPausedRef.current) return // Agent 模式下画面只读，敲键不转发也不接管
    // 输入法组合中：按键属于输入法（key 为 "Process"/keyCode 229），不转发也不
    // preventDefault，否则组合被打断；组合结果统一由 flushIme 发送。
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return
    const mod = e.ctrlKey || e.metaKey
    if (mod && (e.key === "v" || e.key === "V")) {
      e.preventDefault()
      pasteFromClipboard()
      return
    }
    if (mod && (e.key === "c" || e.key === "C")) {
      e.preventDefault()
      copySelection()
      return
    }
    e.preventDefault()
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
      sendControl({ type: "key", sub: "char", text: e.key })
      return
    }
    sendControl({ type: "key", sub: "down", key: e.key, modifiers: mods(e) })
    sendControl({ type: "key", sub: "up", key: e.key, modifiers: mods(e) })
  }

  return {
    imeRef,
    composingRef,
    imePos,
    ripples,
    dragRef,
    sendControl,
    onMouse,
    onMove,
    onWheel,
    onKey,
    flushIme,
  }
}
