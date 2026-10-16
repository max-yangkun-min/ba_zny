import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { Assumption } from '@/components/elite-design/studio/spec/schema'

interface Rect { top: number; left: number; width: number; height: number }

interface Props {
  frameRef: RefObject<HTMLDivElement | null>
  stageRef: RefObject<HTMLIFrameElement | null>
  mode: 'module' | 'story'
  anchorId: string
  revision: number
  text: string
  microLabel?: string
  actionType?: string
  actionValue?: string
  typeSpeedMs?: number
  subtitleFs?: number
  intro?: string
  pageEnter?: string
  assumptions: Assumption[]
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
  const [typed, setTyped] = useState('')
  const calloutRef = useRef<HTMLDivElement>(null)
  const measureRevisionRef = useRef(revision)
  const tapRevisionRef = useRef(revision)
  const typeRevisionRef = useRef(revision)
  const reduced = prefersReducedMotion()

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
      if (r) done = true
    }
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
        }
      }, 520)
      return () => window.clearTimeout(t)
    }
  }, [revision, mode, isTap, reduced, anchorId, stageRef])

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
      }
    }
    if (reduced) {
      setTyped(full)
      writeEl(full)
      return
    }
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
    }, 540)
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

  useLayoutEffect(() => {
    const el = calloutRef.current
    const frame = frameRef.current
    if (mode !== 'module' || !el || !frame || !box) return
    const fw = frame.clientWidth
    const fh = frame.clientHeight
    const cw = el.offsetWidth
    const ch = el.offsetHeight
    const gap = 10
    let top = box.top + box.height + gap
    if (top + ch > fh - 8) {
      const above = box.top - ch - gap
      top = above >= 8 ? above : Math.max(8, Math.min(box.top, fh - ch - 8))
    }
    let left = Math.min(box.left, fw - cw - 8)
    left = Math.max(8, left)
    el.style.top = `${top}px`
    el.style.left = `${left}px`
  })

  return (
    <div className="demo-overlay" aria-hidden>
      {pageEnter && <div className="page-enter-card">{pageEnter}</div>}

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

      {mode === 'story' && rect && isTap && !reduced && tapped && (
        <span key={`ripple-${revision}`} className="click-ripple" style={{ top: cursorY, left: cursorX }} />
      )}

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
