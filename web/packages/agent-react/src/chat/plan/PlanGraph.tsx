import type { PlanDocument, PlanLeafStatus, PlanNode } from "@blade-hq/agent-client"
import {
  deriveParentStatus, isTerminalPlanStatus, matchingPlanExecution, planStatusLabels, type PlanAgentActions,
} from "./presentation"

const WIDTH = 212
const HEIGHT = 124
const COLUMN = WIDTH + 52
const ROW = HEIGHT + 16
const INSET = 16

interface Point { x: number; y: number }

export function layoutPlan(nodes: PlanNode[]) {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const stages = new Map<string, PlanNode[]>()
  for (const node of nodes) {
    if (!node.parent_id) continue
    const children = stages.get(node.parent_id) ?? []
    children.push(node)
    stages.set(node.parent_id, children)
  }
  const layers = new Map<string, number>()
  const layer = (id: string): number => {
    const cached = layers.get(id)
    if (cached !== undefined) return cached
    const node = byId.get(id)
    if (!node) return -1
    // A stage completes after its children. Use the same implicit dependencies
    // as the runner when assigning layers, including dependencies across stages.
    layers.set(id, 0)
    const dependencies = [...(node.depends_on ?? []), ...(stages.get(id) ?? []).map((child) => child.id)]
    const result = Math.max(0, ...dependencies.map((dependency) => layer(dependency) + 1))
    layers.set(id, result)
    return result
  }

  const positions = new Map<string, Point>()
  const groups: { id: string; top: number; height: number; width: number }[] = []
  let y = INSET
  const place = (members: PlanNode[], stage?: PlanNode) => {
    const rows = new Map<number, number>()
    const firstLayer = Math.min(...members.map((node) => layer(node.id)))
    const lastLayer = Math.max(...members.map((node) => layer(node.id)))
    const inset = stage ? INSET : 0
    for (const node of members) {
      const column = layer(node.id)
      const row = rows.get(column) ?? 0
      positions.set(node.id, { x: INSET + column * COLUMN, y: y + inset + row * ROW })
      rows.set(column, row + 1)
    }
    const height = Math.max(...rows.values()) * ROW
    if (stage) {
      groups.push({
        id: stage.id,
        top: y,
        height: height + INSET,
        width: (lastLayer - firstLayer) * COLUMN + WIDTH + INSET * 2,
      })
    }
    y += height + inset * 2
  }
  const roots = nodes.filter((node) => !node.parent_id)
  const independent = roots.filter((node) => !stages.has(node.id))
  if (independent.length) place(independent)
  for (const root of roots) {
    const children = stages.get(root.id)
    if (children) place([...children, root], root)
  }
  return {
    positions,
    stages,
    groups,
    width: Math.max(0, ...layers.values()) * COLUMN + WIDTH + INSET * 2,
    height: y,
  }
}

export function isFlatPlan(nodes: PlanNode[]): boolean {
  const ids = new Set(nodes.map((node) => node.id))
  return nodes.every(
    (node) => !node.parent_id && !(node.depends_on ?? []).some((dependency) => ids.has(dependency)),
  )
}

export function shouldAnimatePlanDone(previous: PlanLeafStatus | undefined, status: PlanLeafStatus, historical: boolean) {
  return !historical && previous !== undefined && previous !== "done" && status === "done"
}

interface PlanGraphProps {
  plan: PlanDocument
  historical?: boolean
  agentActions?: PlanAgentActions
}

// The classic-script embed loads this factory separately and supplies its React runtime.
export function createPlanGraph(React: typeof import("react")) {
  function GraphNode({
    node, status, point, stage, historical, agentActions, animateEntry,
  }: {
    node: PlanNode; status: PlanLeafStatus; point?: Point; stage: boolean
    historical: boolean; agentActions?: PlanAgentActions; animateEntry: boolean
  }) {
    const previousStatus = React.useRef<PlanLeafStatus | undefined>(undefined)
    const [animateDone, setAnimateDone] = React.useState(false)
    React.useEffect(() => {
      if (previousStatus.current !== status) {
        setAnimateDone(shouldAnimatePlanDone(previousStatus.current, status, historical))
        previousStatus.current = status
      }
    }, [status, historical])
    const ref = node.agent_ref
    const execution = !historical && ref?.execution_id
      ? matchingPlanExecution(ref, agentActions?.findExecution?.(ref)) : undefined
    const agentRunning = execution?.status === "running" && !isTerminalPlanStatus(status)
    const binding = ref && <>{ref.agent.split("/").filter(Boolean).at(-1)} · {agentRunning ? "运行中" : "已绑定"}</>

    return (
      <li
        className="blade-plan-node"
        data-status={status}
        data-stage={stage || undefined}
        data-enter={animateEntry || undefined}
        data-agent-running={agentRunning || undefined}
        style={point ? { width: WIDTH, height: HEIGHT, transform: `translate(${point.x}px, ${point.y}px)` } : undefined}
      >
        <div className="blade-plan-node-body">
          <div className="blade-plan-node-status">
            {status === "done" ? (
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <path className={animateDone ? "blade-plan-check" : undefined} d="M3 8l3 3 7-7" pathLength="1" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            ) : <span className="blade-plan-dot" />}
            {planStatusLabels[status]}
          </div>
          <div className="blade-plan-node-label" title={node.label}>{node.label}</div>
          {node.note && <div className="blade-plan-node-note" title={node.note}>{node.note}</div>}
          {binding && (execution && agentActions?.openExecution ? (
            <button type="button" className="blade-plan-binding" title={ref?.agent} onClick={() => agentActions.openExecution?.(execution)}>{binding}</button>
          ) : <span className="blade-plan-binding" title={ref?.agent}>{binding}</span>)}
        </div>
      </li>
    )
  }

  return function PlanGraph({ plan, historical = false, agentActions }: PlanGraphProps) {
    const firstNodes = React.useRef(new Set(plan.nodes.map((node) => node.id)))
    const flat = React.useMemo(() => isFlatPlan(plan.nodes), [plan.nodes])
    const { positions, stages, groups, width, height } = React.useMemo(
      () => (flat ? { positions: new Map<string, Point>(), stages: new Map<string, PlanNode[]>(), groups: [], width: 0, height: 0 } : layoutPlan(plan.nodes)),
      [flat, plan.nodes],
    )
    const arrowId = React.useId()
    const statuses = new Map(plan.nodes.map((node) => [
      node.id, stages.has(node.id) ? deriveParentStatus(stages.get(node.id) ?? []) : (node.status ?? "pending"),
    ]))
    const live = !historical && plan.phase === "executing"

    if (flat) {
      return (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users must be able to scroll the canvas.
        <section className="blade-plan-scroll" aria-label="计划流程图" tabIndex={0}>
          <div className="blade-plan-canvas" data-layout="grid" data-live={live || undefined}>
            <ul className="blade-plan-nodes" aria-label="执行步骤">
              {plan.nodes.map((node) => (
                <GraphNode
                  key={node.id}
                  node={node}
                  status={statuses.get(node.id) ?? "pending"}
                  stage={false}
                  historical={historical}
                  agentActions={live ? agentActions : undefined}
                  animateEntry={!historical && !firstNodes.current.has(node.id)}
                />
              ))}
            </ul>
          </div>
        </section>
      )
    }

    return (
      // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users must be able to scroll the canvas.
      <section className="blade-plan-scroll" aria-label="计划流程图" tabIndex={0}>
        <div className="blade-plan-canvas" data-live={live || undefined} style={{ width, height }}>
          {groups.map((group) => {
            const members = [...(stages.get(group.id) ?? []).map((node) => node.id), group.id]
            const left = Math.min(...members.map((id) => positions.get(id)?.x ?? INSET)) - INSET / 2
            return <div key={group.id} className="blade-plan-stage" style={{ left, top: group.top + 4, width: group.width - INSET, height: group.height }} />
          })}
          <svg className="blade-plan-edges" width={width} height={height} aria-hidden="true">
            <defs>
              <marker id={arrowId} viewBox="0 0 10 10" refX={8} refY={5} markerWidth={6} markerHeight={6} orient="auto-start-reverse">
                <path d="M0 0l10 5-10 5z" fill="hsl(var(--muted-foreground))" />
              </marker>
            </defs>
            {plan.nodes.flatMap((node) => [...new Set(node.depends_on)].map((fromId) => {
              const from = positions.get(fromId)
              const to = positions.get(node.id)
              if (!from || !to) return null
              const x1 = from.x + WIDTH
              const y1 = from.y + HEIGHT / 2
              const x2 = to.x - 3
              const y2 = to.y + HEIGHT / 2
              const mid = (x1 + x2) / 2
              const path = `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`
              const active = live && statuses.get(node.id) === "running" && statuses.get(fromId) === "done"
              return (
                <g key={`${fromId}:${node.id}`}>
                  <path d={path} className="blade-plan-edge" markerEnd={`url(#${arrowId})`} />
                  {active && <path d={path} className="blade-plan-flow" />}
                </g>
              )
            }))}
          </svg>
          <ul className="blade-plan-nodes" aria-label="执行步骤">
            {plan.nodes.map((node) => {
              const point = positions.get(node.id)
              if (!point) return null
              return (
                <GraphNode
                  key={node.id}
                  node={node}
                  status={statuses.get(node.id) ?? "pending"}
                  point={point}
                  stage={stages.has(node.id)}
                  historical={historical}
                  agentActions={live ? agentActions : undefined}
                  animateEntry={!historical && !firstNodes.current.has(node.id)}
                />
              )
            })}
          </ul>
        </div>
      </section>
    )
  }
}
