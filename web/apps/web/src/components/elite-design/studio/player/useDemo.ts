import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ProductSpec, StepAction } from '@/components/elite-design/studio/spec/schema'
import { screenById } from '@/components/elite-design/studio/spec/schema'
import { applyMutations, clone } from '@/components/elite-design/studio/render/state'

export type DemoMode = 'module' | 'story'

export interface Keyframe {
  screenId: string
  anchorId: string
  /** 说明文本：模块=callout，故事=subtitle */
  text: string
  /** 鼠标旁的动作微标（故事模式），如「点击」「输入 三体」 */
  microLabel?: string
  action?: StepAction
  assumptionId?: string
  /** 故事模式：这一步属于哪条故事（用于显示当前故事主题） */
  storyName?: string
  /** 故事模式：这是一条故事的"现在开始演示 X"标题卡（独立一步，不带步骤内容/锚点） */
  intro?: boolean
  /** 换页节点："进入 XXX 页面"，该步期间持续显示，不带步骤内容/锚点 */
  pageEnter?: boolean
  /** 页面名（换页节点用） */
  screenName?: string
  /** 是否是首个页面节点（起始页：显示"当前在 XXX 页"而非"进入"） */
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
  /** 单步时长（ms），用于进度条动画时长 */
  stepMs: number
  /** 全部演示完毕（谢幕） */
  finished: boolean
  /** 当前屏 id */
  screenId: string
  /** 当前屏的实时 mockState（已折叠到当前步的改动） */
  state: Record<string, unknown>
  current?: Keyframe
  play: () => void
  pause: () => void
  toggle: () => void
  next: () => void
  prev: () => void
  seek: (i: number) => void
  restart: () => void
  /** 谢幕后重播：回到第 0 步并自动播放 */
  replay: () => void
  /** 手动模式：点击某锚点。命中当前步锚点则前进 */
  handleAnchorClick: (anchorId: string) => void
}

// 折叠 mockState：把 0..upto 步里、属于各屏的改动依次应用到该屏初始态。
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
      const sel = moduleIds && moduleIds.length ? new Set(moduleIds) : null
      base = spec.moduleTour
        .filter((t) => !sel || sel.has(screenById(spec, t.screenId)?.moduleId ?? ''))
        .map((t) => ({
          screenId: t.screenId,
          anchorId: t.anchorId,
          text: t.callout,
          assumptionId: t.assumptionId,
        }))
    } else {
      // 故事模式：把选中的故事按顺序拼起来连续演示。
      // 每条故事前插入一张独立的"现在开始演示 X"标题卡（单独一步），再接该故事的各步骤，
      // 使开场字幕与第一步的步骤字幕分开、不合并。
      const sel = storyIds && storyIds.length ? new Set(storyIds) : null
      const stories = spec.userStories.filter((s) => !sel || sel.has(s.id))
      base = stories.flatMap((story) => {
        const first = story.steps[0]
        if (!first) return []
        const introKf: Keyframe = {
          screenId: first.screenId, // 停在第一步所在屏，但不带锚点/步骤文本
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

    // 在每次换页处插入一个"进入 XXX 页面"节点（该步期间持续显示）。
    // intro 标题卡本身即代表进入首页，故不在其前再插；它会更新"当前页"。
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
          pageInitial: lastScreen === null, // 序列里第一个页面节点 = 起始页
        })
        lastScreen = kf.screenId
      }
      out.push(kf)
    }
    return out
  }, [spec, mode, storyIds, moduleIds])

  const [index, setIndex] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [finished, setFinished] = useState(false) // 全部演示完 → 谢幕
  const timer = useRef<number | null>(null)
  const didAuto = useRef(false)

  // 进入/切换视角/故事/模块/案例时回到第 0 步。URL play=1 是一次性自动播放意图；
  // spec 加载后会对齐模块/故事选择，不能把已经触发的自动播放重置成暂停。
  useEffect(() => {
    setIndex(0)
    setPlaying(autoPlay && didAuto.current && keyframes.length > 0)
    setFinished(false)
  }, [mode, storyIds, moduleIds, spec, autoPlay, keyframes.length])

  // 自动播放（URL play=1 固化）：关键帧就绪后自动开播一次
  useEffect(() => {
    if (autoPlay && !didAuto.current && keyframes.length) {
      didAuto.current = true
      setFinished(false)
      setIndex(0)
      setPlaying(true)
    }
  }, [autoPlay, keyframes.length])

  const clear = () => {
    if (timer.current != null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }

  // 自动播放：像放视频，逐帧推进；到最后一步停留一会儿后谢幕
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
  }, [playing, index, keyframes.length, stepMs])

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
