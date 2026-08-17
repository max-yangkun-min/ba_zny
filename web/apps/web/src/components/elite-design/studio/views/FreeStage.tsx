import { useEffect, useMemo, useRef, useState } from 'react'
import type { ProductSpec } from '@/components/elite-design/studio/spec/schema'
import { screenById } from '@/components/elite-design/studio/spec/schema'
import { PrototypeStage } from '@/components/elite-design/studio/render/PrototypeStage'
import { buildInteractionMap } from '@/components/elite-design/studio/player/interactions'
import { applyMutations, clone } from '@/components/elite-design/studio/render/state'

// 自由游览：没有进度条，用户自己点原型。点击行为从故事投影而来（点了会改数据 / 会跳页）。
export function FreeStage({ spec }: { spec: ProductSpec }) {
  const map = useMemo(() => buildInteractionMap(spec), [spec])
  const firstScreen = spec.modules[0]?.screens[0] ?? spec.screens[0]?.id ?? ''

  const [screenId, setScreenId] = useState(firstScreen)
  const [states, setStates] = useState<Record<string, Record<string, unknown>>>(() =>
    Object.fromEntries(spec.screens.map((s) => [s.id, clone(s.mockState ?? {})])),
  )
  const stageRef = useRef<HTMLIFrameElement>(null)

  const reset = () => {
    setStates(Object.fromEntries(spec.screens.map((s) => [s.id, clone(s.mockState ?? {})])))
    setScreenId(firstScreen)
  }
  useEffect(() => {
    setStates(Object.fromEntries(spec.screens.map((s) => [s.id, clone(s.mockState ?? {})])))
    setScreenId(firstScreen)
  }, [firstScreen, spec.screens]) // 换 spec 时重置

  const onAnchorClick = (anchorId: string) => {
    const it = map[screenId]?.[anchorId]
    if (!it) return
    if (it.mutate?.length) {
      setStates((prev) => ({ ...prev, [screenId]: applyMutations(prev[screenId], it.mutate) }))
    }
    if (it.next) setScreenId(it.next)
  }

  // 原型内导航元素 data-goto="<screenId>" → 直接切到该屏
  const onGoto = (id: string) => {
    if (screenById(spec, id)) setScreenId(id)
  }

  const screen = screenById(spec, screenId)

  return (
    <div className="stage-area">
      <div className="demo-topbar free-nav">
        <span className="mini-label">自由游览 · 点原型体验，页面：</span>
        {spec.screens.map((s) => (
          <button
            type="button"
            key={s.id}
            className={`chip${s.id === screenId ? ' chip-active' : ''}`}
            onClick={() => setScreenId(s.id)}
          >
            {s.name}
          </button>
        ))}
        <span className="toolbar-spacer" />
        <button type="button" className="ghost-btn" onClick={reset}>重置数据</button>
      </div>
      <div className="demo-frame">
        {screen ? (
          <PrototypeStage
            key={screenId}
            screen={screen}
            state={states[screenId] ?? screen.mockState ?? {}}
            style={spec.style}
            css={spec.css}
            stageRef={stageRef}
            onAnchorClick={onAnchorClick}
            onGoto={onGoto}
          />
        ) : (
          <div className="empty-stage">没有可展示的屏幕</div>
        )}
      </div>
    </div>
  )
}
