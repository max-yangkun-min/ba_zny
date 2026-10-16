
export interface GraphCommit {
  sha: string
  parents: string[]
}

export interface GraphRowLayout {
  lane: number
  passLanesTop: number[]
  passLanesBottom: number[]
  mergeFrom: number[]
  forkTo: number[]
  hasIncoming: boolean
  hasParent: boolean
}

export interface LaneState {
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
