// 提交历史泳道布局：按 topo 序流式扫描，把每个提交放进一条泳道（列），
// 并给出该行需要绘制的连线段。纯函数、支持分页续算（把上一页的 state 传回来）。

export interface GraphCommit {
  sha: string
  parents: string[]
}

export interface GraphRowLayout {
  /** 节点所在列 */
  lane: number
  /** 上半行需要画竖线的列（不含节点列与汇入曲线列） */
  passLanesTop: number[]
  /** 下半行需要画竖线的列（不含节点列） */
  passLanesBottom: number[]
  /** 上半行从这些列画曲线汇入节点（等待此提交的其他泳道） */
  mergeFrom: number[]
  /** 下半行从节点画曲线分出到这些列（merge commit 的其他父提交） */
  forkTo: number[]
  /** 节点上方是否有线（有泳道在等它） */
  hasIncoming: boolean
  /** 节点下方是否有线（有父提交） */
  hasParent: boolean
}

export interface LaneState {
  /** 每条泳道正在等待的父提交 sha；null 表示空闲槽位 */
  lanes: (string | null)[]
}

export function layoutGraphRows(
  commits: GraphCommit[],
  state?: LaneState,
): { rows: GraphRowLayout[]; state: LaneState; maxLanes: number } {
  const lanes: (string | null)[] = state ? [...state.lanes] : []
  const rows: GraphRowLayout[] = []
  let maxLanes = 1

  for (const commit of commits) {
    const incoming: number[] = []
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] === commit.sha) incoming.push(i)
    }
    let lane = incoming.length > 0 ? incoming[0] : lanes.indexOf(null)
    if (lane === -1) {
      lane = lanes.length
      lanes.push(null)
    }

    const passLanesTop: number[] = []
    for (let i = 0; i < lanes.length; i++) {
      if (i !== lane && lanes[i] !== null && lanes[i] !== commit.sha) {
        passLanesTop.push(i)
      }
    }
    const mergeFrom = incoming.filter((i) => i !== lane)

    for (const i of mergeFrom) lanes[i] = null
    lanes[lane] = commit.parents[0] ?? null

    const forkTo: number[] = []
    for (const parent of commit.parents.slice(1)) {
      let target = lanes.indexOf(parent)
      if (target === -1) {
        target = lanes.indexOf(null)
        if (target === -1) {
          target = lanes.length
          lanes.push(parent)
        } else {
          lanes[target] = parent
        }
      }
      if (target !== lane) forkTo.push(target)
    }

    // forkTo 目标列由分叉曲线绘制，不再叠加竖线，避免半行悬空线段
    const passLanesBottom: number[] = []
    for (let i = 0; i < lanes.length; i++) {
      if (i !== lane && lanes[i] !== null && !forkTo.includes(i)) {
        passLanesBottom.push(i)
      }
    }

    rows.push({
      lane,
      passLanesTop,
      passLanesBottom,
      mergeFrom,
      forkTo,
      hasIncoming: incoming.length > 0,
      hasParent: commit.parents.length > 0,
    })
    maxLanes = Math.max(maxLanes, lanes.length, lane + 1)

    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop()
  }

  return { rows, state: { lanes }, maxLanes }
}
