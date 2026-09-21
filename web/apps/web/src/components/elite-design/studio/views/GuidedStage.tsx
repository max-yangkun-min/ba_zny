import { useCallback, useEffect, useRef, useState } from 'react'
import type { Assumption, ProductSpec } from '@/components/elite-design/studio/spec/schema'
import { screenById } from '@/components/elite-design/studio/spec/schema'
import { PrototypeStage } from '@/components/elite-design/studio/render/PrototypeStage'
import { DemoOverlay } from '@/components/elite-design/studio/player/DemoOverlay'
import { PlayerControls } from '@/components/elite-design/studio/player/PlayerControls'
import { useDemo } from '@/components/elite-design/studio/player/useDemo'
import { Chevron } from '@/components/elite-design/studio/components/Chevron'
import { Icon } from '@/components/elite-design/studio/components/Icon'

interface Props {
  spec: ProductSpec
  mode: 'module' | 'story'
  storyIds?: string[]
  showAssumptions: boolean
  moduleIds?: string[]
  stepMs?: number
  subtitleFs?: number
  autoPlay?: boolean
  showBottom?: boolean
  onToggleBottom?: () => void
  onPlayingChange?: (playing: boolean) => void
  onExport?: () => void
  onNextView?: () => void
}

// 演示模式的中央舞台：自动播放 + overlay + 底部进度条。
export function GuidedStage({ spec, mode, storyIds, showAssumptions, moduleIds, stepMs, subtitleFs, autoPlay, showBottom = true, onToggleBottom, onPlayingChange, onExport, onNextView }: Props) {
  const [picked, setPicked] = useState<Assumption | null>(null)
  const demo = useDemo(spec, mode, storyIds, moduleIds, stepMs, autoPlay)

  // 把播放状态上报给上层，用于固化到 URL
  useEffect(() => {
    onPlayingChange?.(demo.playing)
  }, [demo.playing, onPlayingChange])

  // 键盘快捷键：空格 播放/暂停，← → 上一步/下一步（在输入框里打字时不触发）。
  // 同时挂到 window 和原型 iframe 内文档上——否则焦点落在原型里时按键收不到。
  const handleKey = useCallback(
    (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return
      if (e.code === 'Space') {
        e.preventDefault()
        demo.toggle()
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault()
        demo.prev()
      } else if (e.code === 'ArrowRight') {
        e.preventDefault()
        demo.next()
      }
    },
    [demo.toggle, demo.prev, demo.next],
  )
  useEffect(() => {
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [handleKey])
  const frameRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLIFrameElement>(null)

  const screen = screenById(spec, demo.screenId)
  const screenAssumptions = spec.assumptions.filter((a) => a.screenId === demo.screenId)
  const activeAssumptionId = demo.current?.assumptionId

  // 默认只显示干净原型；开始播放（或已推进）后才叠加演示 overlay
  const active = demo.playing || demo.index > 0

  const markers =
    mode === 'module'
      ? demo.playing
        ? screenAssumptions.filter((a) => a.id === activeAssumptionId)
        : showAssumptions
          ? screenAssumptions
          : screenAssumptions.filter((a) => a.id === activeAssumptionId)
      : []

  return (
    <div className="stage-area">
      <div className="demo-frame" ref={frameRef}>
        {screen ? (
          <>
            <PrototypeStage key={screen.id} screen={screen} state={demo.state} style={spec.style} css={spec.css} stageRef={stageRef} onKey={handleKey} />
            {demo.finished && (
              <div className="curtain">
                <div className="curtain-box">
                  <div className="curtain-title">演示完毕</div>
                  <div className="curtain-sub">
                    {mode === 'module' ? '模块导览' : '故事演示'} · 共 {demo.keyframes.length} 步
                  </div>
                  <div className="curtain-actions">
                    <button type="button" className="curtain-replay" onClick={demo.replay}>↻ 重播</button>
                    {onNextView && <button type="button" className="curtain-ghost" onClick={onNextView}>下一个视角 →</button>}
                    {onExport && (
                      <button type="button" className="curtain-ghost" onClick={onExport}>
                        <Icon name="download" size={14} /> 导出
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
            {active && !demo.finished && (
              <DemoOverlay
                frameRef={frameRef}
                stageRef={stageRef}
                mode={mode}
                anchorId={demo.current?.anchorId ?? ''}
                revision={demo.index}
                text={demo.current?.text ?? ''}
                microLabel={demo.current?.microLabel}
                actionType={demo.current?.action?.type}
                actionValue={demo.current?.action?.value}
                typeSpeedMs={demo.current?.action?.typeSpeedMs}
                subtitleFs={subtitleFs}
                intro={mode === 'story' && demo.current?.intro ? demo.current.storyName : undefined}
                pageEnter={
                  demo.current?.pageEnter
                    ? demo.current.pageInitial
                      ? `当前在「${demo.current.screenName}」页`
                      : `进入「${demo.current.screenName}」页面`
                    : undefined
                }
                assumptions={markers}
                activeAssumptionId={activeAssumptionId}
                onAssumptionClick={setPicked}
              />
            )}
          </>
        ) : (
          <div className="empty-stage">没有可展示的屏幕</div>
        )}
      </div>

      {showBottom && (
        <div className="demo-bottom">
          {/* 左侧信息固定占位：故事名、页面名和步数都会随播放变长变短，直接放进
              flex 行里会把后面的播放按钮一起推着走，用户瞄准时按钮已经挪开了。
              这里给信息区一个与内容无关的宽度，长了就省略，播放按钮的横坐标恒定。 */}
          <div className="demo-bottom-info">
            {mode === 'story' && demo.current?.storyName && (
              <span className="story-chip">
                📖 <span className="story-chip-name">{demo.current.storyName}</span>
              </span>
            )}
            {screen && (
              <span className="pageinfo">
                <span className="dot" />
                <span className="pageinfo-name">{screen.name}</span>
                {demo.keyframes.length > 0 && <span className="sub">· 第 {demo.index + 1}/{demo.keyframes.length} 步</span>}
              </span>
            )}
          </div>
          <PlayerControls demo={demo} />
          {onToggleBottom && (
            <button
              type="button"
              className="edge-tab edge-tab-h edge-tab-bottom-open"
              title="收起进度条"
              onClick={onToggleBottom}
            >
              <Chevron dir="down" />
            </button>
          )}
        </div>
      )}

      {picked && (
        <div className="assume-pop" onMouseDown={() => setPicked(null)}>
          <div className="assume-pop-body" onMouseDown={(e) => e.stopPropagation()}>
            <div className="assume-pop-title">这是一条假设</div>
            <p className="assume-pop-text">{picked.statement}</p>
            <p className="assume-pop-hint">
              不满意？在左侧对话里说一声即可，例如「{picked.statement.slice(0, 6)}… 改成 ___」，智能体会重排原型。
            </p>
            <button type="button" className="pbtn" onClick={() => setPicked(null)}>知道了</button>
          </div>
        </div>
      )}
    </div>
  )
}
