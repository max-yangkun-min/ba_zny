import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { Assumption } from '@/components/elite-design/studio/spec/schema'

interface Rect { top: number; left: number; width: number; height: number }

interface Props {
  frameRef: RefObject<HTMLDivElement | null>
  stageRef: RefObject<HTMLIFrameElement | null>
  mode: 'module' | 'story'
  anchorId: string
  /** 触发重新测量的信号（一般传当前步 index） */
  revision: number
  text: string
  microLabel?: string
  /** 当前步的动作类型，用于点击效果 */
  actionType?: string
  /** type:'input' 时要逐字敲进锚点输入框的文字 */
  actionValue?: string
  /** 逐字输入的每字间隔（ms），省略则按步长自适应 */
  typeSpeedMs?: number
  /** 字幕字号（px） */
  subtitleFs?: number
  /** 故事起始：显示"现在开始演示：X" */
  intro?: string
  /** 换页节点：显示"进入 XXX 页面"（该步持续显示，居中） */
  pageEnter?: string
  /** 当前屏上要标出的假设（模块模式） */
  assumptions: Assumption[]
  /** 当前步高亮的那条假设 */
  activeAssumptionId?: string
  onAssumptionClick?: (a: Assumption) => void
}

const prefersReducedMotion = () =>
  typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches

export function DemoOverlay({
  frameRef, stageRef, mode, anchorId, revision, text, microLabel, actionType, actionValue, typeSpeedMs, subtitleFs, intro, pageEnter,
  assumptions, activeAssumptionId, onAssumptionClick,
}: Props) {
  const [rect, setRect] = useState<Rect | null>(null)
  const [markers, setMarkers] = useState<Array<{ a: Assumption; rect: Rect }>>([])
  const [tapped, setTapped] = useState(false)
  const isType = mode === 'story' && actionType === 'input' && !!actionValue
  const [typed, setTyped] = useState('') // 逐字输入已敲出的部分
  const calloutRef = useRef<HTMLDivElement>(null)
  const measureRevisionRef = useRef(revision)
  const tapRevisionRef = useRef(revision)
  const typeRevisionRef = useRef(revision)
  const reduced = prefersReducedMotion()

  // 在 iframe 的 contentDocument 里测锚点，换算到 frame 坐标（iframe 基本铺满 frame，offset≈0）
  const rectOf = useCallback((aid: string): Rect | null => {
    const iframe = stageRef.current
    const frame = frameRef.current
    const cdoc = iframe?.contentDocument
    if (!iframe || !frame || !cdoc) return null
    const el = cdoc.querySelector<HTMLElement>(`[data-anchor="${CSS.escape(aid)}"]`)
    if (!el) return null
    const r = el.getBoundingClientRect()
    const io = iframe.getBoundingClientRect()
    const fo = frame.getBoundingClientRect()
    return { top: r.top + (io.top - fo.top), left: r.left + (io.left - fo.left), width: r.width, height: r.height }
  }, [frameRef, stageRef])

  const measure = useCallback((): Rect | null => rectOf(anchorId), [rectOf, anchorId])

  useLayoutEffect(() => {
    // 无锚点（换页节点 / 开场标题卡）：清掉上一步的高亮框，别让它残留
    if (!anchorId) {
      setRect(null)
      setMarkers([])
      return
    }
    let done = false
    measureRevisionRef.current = revision
    const effectRevision = revision
    const run = () => {
      if (done || measureRevisionRef.current !== effectRevision) return
      const r = measure()
      if (r) setRect(r)
      const found: Array<{ a: Assumption; rect: Rect }> = []
      for (const a of assumptions) {
        if (!a.anchorId) continue
        const rr = rectOf(a.anchorId)
        if (rr) found.push({ a, rect: rr })
      }
      setMarkers(found)
      if (r) done = true // 命中后停止重试
    }
    // iframe srcdoc 异步加载，重试若干次直到锚点出现
    const timers = [0, 100, 250, 500, 900].map((d) => window.setTimeout(run, d))
    return () => {
      for (const t of timers) {
        window.clearTimeout(t)
      }
    }
  }, [measure, rectOf, revision, assumptions, anchorId])

  useEffect(() => {
    const onResize = () => setRect(measure())
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [measure])

  const isTap = actionType === 'click' || actionType === 'select' || actionType === 'navigate'

  // 先让鼠标移动到目标（~0.5s），落位后再触发"按下 + 光圈"——即"先点击再显示效果"。
  // 落位时【真的】点一下原型里的目标元素，触发它自己的交互（弹窗/切 tab/加购物车…），
  // 这样自包含原型在演示里也会有反应，而不只是一个飘过的光标。
  useEffect(() => {
    tapRevisionRef.current = revision
    const effectRevision = revision
    setTapped(false)
    if (mode === 'story' && isTap && !reduced) {
      const t = window.setTimeout(() => {
        if (tapRevisionRef.current !== effectRevision) return
        setTapped(true)
        try {
          const el = stageRef.current?.contentDocument?.querySelector<HTMLElement>(
            `[data-anchor="${CSS.escape(anchorId)}"]`,
          )
          el?.click()
        } catch {
          /* 跨域/未就绪时忽略 */
        }
      }, 520)
      return () => window.clearTimeout(t)
    }
  }, [revision, mode, isTap, reduced, anchorId, stageRef])

  // 故事模式的"输入文字事件"：光标落位后逐字打字，并把内容【真的】写进锚点对应的
  // 输入框（<input>/<textarea>/contenteditable），派发 input 事件触发其自身 oninput，
  // 让自包含原型的搜索框/表单在演示里像被人一个字一个字敲进去。
  useEffect(() => {
    typeRevisionRef.current = revision
    const effectRevision = revision
    setTyped('')
    if (!isType || !actionValue) return
    const full = actionValue
    const findEl = () =>
      stageRef.current?.contentDocument?.querySelector<HTMLElement>(`[data-anchor="${CSS.escape(anchorId)}"]`) ?? null
    const writeEl = (v: string) => {
      try {
        const el = findEl()
        if (!el) return
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          el.focus()
          el.value = v
          el.dispatchEvent(new Event('input', { bubbles: true }))
        } else {
          if (el.isContentEditable) el.focus()
          el.textContent = v
        }
      } catch {
        /* 跨域/未就绪时忽略 */
      }
    }
    if (reduced) {
      setTyped(full)
      writeEl(full)
      return
    }
    // 每字间隔：优先用 spec 指定，否则按剩余步长自适应（长文本自动加速，短文本更从容）
    const per = typeSpeedMs ?? Math.max(45, Math.min(120, Math.floor(1600 / full.length)))
    let i = 0
    const timers: number[] = []
    const start = window.setTimeout(function tick() {
      if (typeRevisionRef.current !== effectRevision) return
      i += 1
      const slice = full.slice(0, i)
      setTyped(slice)
      writeEl(slice)
      if (i < full.length) timers.push(window.setTimeout(tick, per))
    }, 540) // 与鼠标落位（~520ms）对齐，落定即开敲
    timers.push(start)
    return () => {
      for (const t of timers) {
        window.clearTimeout(t)
      }
    }
  }, [revision, isType, actionValue, typeSpeedMs, anchorId, stageRef, reduced])

  const pad = 6
  const box = rect
    ? { top: rect.top - pad, left: rect.left - pad, width: rect.width + pad * 2, height: rect.height + pad * 2 }
    : null

  const cursorX = rect ? rect.left + rect.width / 2 : 0
  const cursorY = rect ? rect.top + rect.height / 2 : 0

  // callout 智能定位：下方放不下就翻到上方；再放不下就贴边；始终夹在 frame 内，避免被挤出页面
  useLayoutEffect(() => {
    const el = calloutRef.current
    const frame = frameRef.current
    if (mode !== 'module' || !el || !frame || !box) return
    const fw = frame.clientWidth
    const fh = frame.clientHeight
    const cw = el.offsetWidth
    const ch = el.offsetHeight
    const gap = 10
    let top = box.top + box.height + gap // 优先下方
    if (top + ch > fh - 8) {
      const above = box.top - ch - gap
      top = above >= 8 ? above : Math.max(8, Math.min(box.top, fh - ch - 8)) // 上方，否则夹住
    }
    let left = Math.min(box.left, fw - cw - 8)
    left = Math.max(8, left)
    el.style.top = `${top}px`
    el.style.left = `${left}px`
  })

  return (
    <div className="demo-overlay" aria-hidden>
      {/* 换页节点：居中显示"进入/当前在 XXX 页"，该步期间持续显示（文案由上层给全） */}
      {pageEnter && <div className="page-enter-card">{pageEnter}</div>}

      {/* 模块模式：聚光灯描框 */}
      {mode === 'module' && box && (
        <>
          <div className="spotlight" style={{ top: box.top, left: box.left, width: box.width, height: box.height }} />
          <div className="callout" ref={calloutRef} style={{ top: box.top + box.height + 10, left: Math.max(8, box.left) }}>
            {text}
            {activeAssumptionId && (
              <span className="callout-assume">假设 · 点 ⓘ 可否决</span>
            )}
          </div>
        </>
      )}

      {/* 假设标注（常驻/按需） */}
      {mode === 'module' &&
        markers.map(({ a, rect: r }) => (
          <button
            type="button"
            key={a.id}
            className={`assume-marker${a.id === activeAssumptionId ? ' assume-marker-active' : ''}`}
            style={{ top: r.top - 8, left: r.left + r.width - 8 }}
            onClick={() => onAssumptionClick?.(a)}
            title={a.statement}
          >
            ⓘ
          </button>
        ))}

      {/* 故事模式：点击光圈（鼠标落位后才触发，先点击再显示效果） */}
      {mode === 'story' && rect && isTap && !reduced && tapped && (
        <span key={`ripple-${revision}`} className="click-ripple" style={{ top: cursorY, left: cursorX }} />
      )}

      {/* 故事模式：模拟鼠标 + 动作微标 */}
      {mode === 'story' && rect && (
        <div
          key={`cursor-${revision}`}
          className={`sim-cursor${isTap && !reduced && tapped ? ' sim-cursor-tap' : ''}`}
          style={{ top: cursorY, left: cursorX, transition: reduced ? 'none' : undefined }}
        >
          <svg width="22" height="22" viewBox="0 0 24 24" className="cursor-icon" aria-hidden="true">
            <path d="M4 2l7 18 2.5-7L20 10z" fill="#111" stroke="#fff" strokeWidth="1.4" />
          </svg>
          {isType ? (
            <span className="cursor-label cursor-typing">
              输入「{typed}<span className="type-caret" />」
            </span>
          ) : (
            microLabel && <span className="cursor-label">{microLabel}</span>
          )}
        </div>
      )}

      {/* 故事模式：底部字幕条。intro 是独立的"现在开始演示 X"标题卡，与步骤字幕分开呈现 */}
      {mode === 'story' && (intro || text) && (
        <div
          className={`subtitle-bar${intro && !text ? ' subtitle-bar-intro' : ''}`}
          style={subtitleFs ? { fontSize: subtitleFs } : undefined}
        >
          {intro && <span className="subtitle-intro">现在开始演示：{intro}</span>}
          {text}
        </div>
      )}
    </div>
  )
}
