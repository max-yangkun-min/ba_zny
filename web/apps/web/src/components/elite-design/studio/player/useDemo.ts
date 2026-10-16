import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ProductSpec, StepAction } from '@/components/elite-design/studio/spec/schema'
import { screenById } from '@/components/elite-design/studio/spec/schema'
import { applyMutations, clone } from '@/components/elite-design/studio/render/state'

export type DemoMode = 'module' | 'story'

export interface Keyframe {
  screenId: string
  anchorId: string
  text: string
  microLabel?: string
  action?: StepAction
  assumptionId?: string
  storyName?: string
  intro?: boolean
  pageEnter?: boolean
  screenName?: string
  pageInitial?: boolean
}

export const STEP_MS = 2600

function microLabel(action: StepAction): string {
  switch (action.type) {
    case 'input':
      return `输入「${action.value ?? ''}」`
    case 'select':
      return `选择 ${action.value ?? ''}`
    case 'click':
      return '点击'
    case 'navigate':
      return '跳转'
    default:
      return ''
  }
}

export interface DemoController {
  mode: DemoMode
  keyframes: Keyframe[]
  index: number
  playing: boolean
  stepMs: number
  finished: boolean
  screenId: string
  state: Record<string, unknown>
  current?: Keyframe
  play: () => void
  pause: () => void
  toggle: () => void
  next: () => void
  prev: () => void
  seek: (i: number) => void
  restart: () => void
  replay: () => void
  handleAnchorClick: (anchorId: string) => void
}

function computeStates(spec: ProductSpec, keyframes: Keyframe[], upto: number): Record<string, Record<string, unknown>> {
  const map: Record<string, Record<string, unknown>> = {}
  for (let i = 0; i <= upto && i < keyframes.length; i++) {
    const kf = keyframes[i]
    if (!map[kf.screenId]) {
      const scr = screenById(spec, kf.screenId)
      map[kf.screenId] = clone(scr?.mockState ?? {})
    }
    if (kf.action?.mutate?.length) {
      map[kf.screenId] = applyMutations(map[kf.screenId], kf.action.mutate)
    }
  }
  return map
}

export function useDemo(
  spec: ProductSpec,
  mode: DemoMode,
  storyIds?: string[],
  moduleIds?: string[],
  stepMs: number = STEP_MS,
  autoPlay = false,
): DemoController {
  const keyframes = useMemo<Keyframe[]>(() => {
    let base: Keyframe[]
    if (mode === 'module') {
      const sel = moduleIds?.length ? new Set(moduleIds) : null
      base = spec.moduleTour
        .filter((t) => !sel || sel.has(screenById(spec, t.screenId)?.moduleId ?? ''))
        .map((t) => ({
          screenId: t.screenId,
          anchorId: t.anchorId,
          text: t.callout,
          assumptionId: t.assumptionId,
        }))
    } else {
      const sel = storyIds?.length ? new Set(storyIds) : null
      const stories = spec.userStories.filter((s) => !sel || sel.has(s.id))
      base = stories.flatMap((story) => {
        const first = story.steps[0]
        if (!first) return []
        const introKf: Keyframe = {
          screenId: first.screenId,
          anchorId: '',
          text: '',
          storyName: story.name,
          intro: true,
        }
        const stepKfs: Keyframe[] = story.steps.map((s) => ({
          screenId: s.screenId,
          anchorId: s.anchorId,
          text: s.subtitle,
          action: s.action,
          microLabel: microLabel(s.action),
          storyName: story.name,
        }))
        return [introKf, ...stepKfs]
      })
    }

    const out: Keyframe[] = []
    let lastScreen: string | null = null
    for (const kf of base) {
      if (kf.intro) {
        out.push(kf)
        lastScreen = kf.screenId
        continue
      }
      if (kf.screenId && kf.screenId !== lastScreen) {
        out.push({
          screenId: kf.screenId,
          anchorId: '',
          text: '',
          pageEnter: true,
          screenName: screenById(spec, kf.screenId)?.name ?? '',
          storyName: kf.storyName,
          pageInitial: lastScreen === null,
        })
        lastScreen = kf.screenId
      }
      out.push(kf)
    }
    return out
  }, [spec, mode, storyIds, moduleIds])

  const [index, setIndex] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [finished, setFinished] = useState(false)
  const timer = useRef<number | null>(null)
  const didAuto = useRef(false)
  const clear = useCallback(() => {
    if (timer.current != null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }, [])

  useEffect(() => {
    setIndex(0)
    setPlaying(autoPlay && didAuto.current && keyframes.length > 0)
    setFinished(false)
  }, [autoPlay, keyframes])

  useEffect(() => {
    if (autoPlay && !didAuto.current && keyframes.length) {
      didAuto.current = true
      setFinished(false)
      setIndex(0)
      setPlaying(true)
    }
  }, [autoPlay, keyframes.length])

  useEffect(() => {
    clear()
    if (!playing) return
    if (index >= keyframes.length - 1) {
      timer.current = window.setTimeout(() => {
        setPlaying(false)
        setFinished(true)
      }, stepMs)
      return clear
    }
    timer.current = window.setTimeout(() => setIndex((i) => Math.min(i + 1, keyframes.length - 1)), stepMs)
    return clear
  }, [playing, index, keyframes.length, stepMs, clear])

  const play = useCallback(() => {
    setFinished(false)
    if (index >= keyframes.length - 1) setIndex(0)
    setPlaying(true)
  }, [index, keyframes.length])
  const pause = useCallback(() => setPlaying(false), [])
  const toggle = useCallback(() => (playing ? setPlaying(false) : play()), [playing, play])
  const next = useCallback(() => { setFinished(false); setPlaying(false); setIndex((i) => Math.min(i + 1, keyframes.length - 1)) }, [keyframes.length])
  const prev = useCallback(() => { setFinished(false); setPlaying(false); setIndex((i) => Math.max(i - 1, 0)) }, [])
  const seek = useCallback((i: number) => { setFinished(false); setPlaying(false); setIndex(Math.max(0, Math.min(i, keyframes.length - 1))) }, [keyframes.length])
  const restart = useCallback(() => { setFinished(false); setIndex(0); setPlaying(false) }, [])
  const replay = useCallback(() => { setFinished(false); setIndex(0); setPlaying(true) }, [])

  const current = keyframes[index]
  const screenId = current?.screenId ?? spec.screens[0]?.id ?? ''
  const states = useMemo(() => computeStates(spec, keyframes, index), [spec, keyframes, index])
  const state = states[screenId] ?? clone(screenById(spec, screenId)?.mockState ?? {})

  const handleAnchorClick = useCallback(
    (anchorId: string) => {
      if (current && anchorId === current.anchorId && index < keyframes.length - 1) {
        setIndex((i) => Math.min(i + 1, keyframes.length - 1))
      }
    },
    [current, index, keyframes.length],
  )

  return {
    mode, keyframes, index, playing, stepMs, finished, screenId, state, current,
    play, pause, toggle, next, prev, seek, restart, replay, handleAnchorClick,
  }
}
