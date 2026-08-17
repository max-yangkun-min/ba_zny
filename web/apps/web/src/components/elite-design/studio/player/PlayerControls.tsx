import { useLayoutEffect, useRef } from 'react'
import type { DemoController } from './useDemo'

export function PlayerControls({ demo }: { demo: DemoController }) {
  const { index, keyframes, playing, stepMs } = demo
  const count = keyframes.length

  // 进度头始终停在当前点 curPct；只有“正向自动播放推进一步”才做 stepMs 线性动画，
  // 其它一切变化（重播/回到开头/后退/跳转）都是瞬移——这样重播绝不会慢慢倒着走。
  const prevIndex = useRef(index)
  const denom = Math.max(1, count - 1)
  const curPct = (index / denom) * 100
  const isForwardStep = playing && index === prevIndex.current + 1
  const fill = curPct
  const trans = isForwardStep ? `${stepMs}ms linear` : index < prevIndex.current ? 'none' : '0.25s ease'
  useLayoutEffect(() => {
    prevIndex.current = index
  }, [index])

  if (count === 0) return <div className="player-empty">这个案例还没有演示脚本。</div>

  return (
    <div className="player">
      <button type="button" className="pbtn pbtn-play" onClick={demo.toggle} title={`${playing ? '暂停' : '播放'}（空格）`}>
        {playing ? '⏸' : '▶'}
      </button>
      <button type="button" className="pbtn" onClick={demo.prev} disabled={index === 0} title="上一步（←）">◀</button>
      <button type="button" className="pbtn" onClick={demo.next} disabled={index >= count - 1} title="下一步（→）">▶</button>

      <fieldset className="timeline" aria-label="关键帧进度">
        <div className="tl-track" />
        <div className="tl-fill" style={{ width: `${fill}%`, transition: `width ${trans}` }} />
        <div className="tl-head" style={{ left: `${fill}%`, transition: `left ${trans}` }} />
        {keyframes.map((kf, i) => (
          <button
            type="button"
            key={i}
            className={`keynode${i === index ? ' keynode-active' : ''}${i < index ? ' keynode-done' : ''}`}
            style={{ left: `${(i / denom) * 100}%` }}
            onClick={() => demo.seek(i)}
            title={`第 ${i + 1} 步：${kf.text}`}
          >
            <span className="keynode-dot" />
          </button>
        ))}
      </fieldset>

      <span className="player-count">{index + 1} / {count}</span>
      <button type="button" className="pbtn" onClick={demo.restart} title="回到开头">⏮</button>
    </div>
  )
}
