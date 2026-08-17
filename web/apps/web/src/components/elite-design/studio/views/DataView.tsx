import { useMemo, useState } from 'react'
import type { ProductSpec } from '@/components/elite-design/studio/spec/schema'

interface Props {
  spec: ProductSpec
}

const W = 640
const H = 380
const NODE_W = 132
const NODE_H = 46

export function DataFlowView({ spec }: Props) {
  const { entities = [], relations = [] } = spec.dataModel ?? {}
  const [algoId, setAlgoId] = useState(spec.algorithms[0]?.id)
  const activeAlgo = spec.algorithms.find((a) => a.id === algoId)
  const highlighted = new Set(activeAlgo?.dependsOn ?? [])

  // 环形布局：确定性、无依赖
  const pos = useMemo(() => {
    const map: Record<string, { x: number; y: number }> = {}
    const n = entities.length
    const cx = W / 2
    const cy = H / 2
    const rx = W / 2 - NODE_W / 2 - 12
    const ry = H / 2 - NODE_H / 2 - 12
    for (const [i, e] of entities.entries()) {
      const ang = (i / Math.max(1, n)) * Math.PI * 2 - Math.PI / 2
      map[e.id] = { x: cx + rx * Math.cos(ang), y: cy + ry * Math.sin(ang) }
    }
    return map
  }, [entities])

  return (
    <div className="data-view">
      <div className="data-graph">
        <div className="panel-title">数据链路 · 依赖图</div>
        <div className="graph-scroll">
          <svg viewBox={`0 0 ${W} ${H}`} className="graph-svg" role="img" aria-label="数据依赖图">
            <defs>
              <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0 0L10 5L0 10z" className="arrow-head" />
              </marker>
            </defs>
            {relations.map((r, i) => {
              const a = pos[r.from]
              const b = pos[r.to]
              if (!a || !b) return null
              const mx = (a.x + b.x) / 2
              const my = (a.y + b.y) / 2
              const on = highlighted.has(r.from) || highlighted.has(r.to)
              return (
                <g key={i} className={`edge${on ? ' edge-on' : ''}`}>
                  <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} markerEnd="url(#arrow)" />
                  {r.label && (
                    <text x={mx} y={my - 4} className="edge-label" textAnchor="middle">
                      {r.label} · {r.type}
                    </text>
                  )}
                </g>
              )
            })}
            {entities.map((e) => {
              const p = pos[e.id]
              const on = highlighted.has(e.id)
              return (
                <g key={e.id} className={`node${on ? ' node-on' : ''}`} transform={`translate(${p.x - NODE_W / 2},${p.y - NODE_H / 2})`}>
                  <rect width={NODE_W} height={NODE_H} rx={10} />
                  <text x={NODE_W / 2} y={19} textAnchor="middle" className="node-name">{e.name}</text>
                  <text x={NODE_W / 2} y={35} textAnchor="middle" className="node-fields">{e.fields?.length ?? 0} 个字段</text>
                </g>
              )
            })}
          </svg>
        </div>
        <p className="data-note">
          静态可探索：选右侧算法，会高亮它依赖的实体。数据流是「用户故事在数据层的投影」。
        </p>
      </div>

      <div className="data-algos">
        <div className="panel-title">算法</div>
        <div className="algo-tabs">
          {spec.algorithms.map((a) => (
            <button type="button" key={a.id} className={`chip${a.id === algoId ? ' chip-active' : ''}`} onClick={() => setAlgoId(a.id)}>
              {a.name}
            </button>
          ))}
        </div>
        {activeAlgo && (
          <div className="algo-detail">
            <div className="algo-badges">
              {activeAlgo.basedOn && <span className="algo-basis">基于 {activeAlgo.basedOn}</span>}
              {activeAlgo.complexity && <span className="algo-cx">复杂度 {activeAlgo.complexity}</span>}
            </div>
            <p className="algo-purpose">{activeAlgo.purpose}</p>
            {activeAlgo.approach && (
              <div className="algo-field"><span className="algo-k">原理</span><p>{activeAlgo.approach}</p></div>
            )}
            {(activeAlgo.inputs || activeAlgo.outputs) && (
              <div className="algo-io">
                {activeAlgo.inputs && <div><span className="algo-k">输入</span> {activeAlgo.inputs}</div>}
                {activeAlgo.outputs && <div><span className="algo-k">输出</span> {activeAlgo.outputs}</div>}
              </div>
            )}
            <div className="algo-deps">
              依赖实体：
              {(activeAlgo.dependsOn ?? []).map((id) => {
                const e = entities.find((x) => x.id === id)
                return <span key={id} className="dep-chip">{e?.name ?? id}</span>
              })}
            </div>
            <pre className="algo-code"><code>{activeAlgo.pseudocode}</code></pre>
            {activeAlgo.notes && activeAlgo.notes.length > 0 && (
              <ul className="algo-notes">
                {activeAlgo.notes.map((n, i) => <li key={i}>{n}</li>)}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
