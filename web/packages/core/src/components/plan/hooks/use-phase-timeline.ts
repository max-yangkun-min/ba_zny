import { useCallback, useEffect, useRef, useState } from "react"
import { clearPlanLog, logPlanEvent } from "../debug-log"
import type { Phase, PlanData } from "../types"

/**
 * Sub-step within the "discovering" phase:
 *  - "pool": all registry skills visible (word cloud)
 *  - "search": search results highlighted one by one
 *  - "select": final selections highlighted one by one
 */
type DiscoverStep = "pool" | "search" | "select"

interface TimelineState {
  phase: Phase
  /** Current sub-step within discovering phase */
  discoverStep: DiscoverStep
  /** How many search results are highlighted in Phase 1 */
  visibleSearchResults: number
  /** How many selected skills are highlighted in Phase 1 */
  visibleSelections: number
  /** Which skill index is currently expanding in Phase 2 (-1 = none) */
  expandingSkill: number
  /** How many skills have been fully expanded */
  expandedSkills: number
  /** How many tree depth levels are visible in Phase 3 */
  visibleDepth: number
}

const POOL_DISPLAY_DURATION = 800
const SKILL_APPEAR_INTERVAL = 400
const SKILL_EXPAND_DURATION = 600
const PHASE_PAUSE = 500
const TREE_LEVEL_INTERVAL = 500

function completeState(data: PlanData): TimelineState {
  return {
    phase: "complete",
    discoverStep: "select",
    visibleSearchResults: data.searchResults.length,
    visibleSelections: data.selectedSkills.length,
    expandingSkill: data.selectedSkills.length,
    expandedSkills: data.selectedSkills.length,
    visibleDepth: getMaxDepth(data) + 1,
  }
}

const IDLE_STATE: TimelineState = {
  phase: "idle",
  discoverStep: "pool",
  visibleSearchResults: 0,
  visibleSelections: 0,
  expandingSkill: -1,
  expandedSkills: 0,
  visibleDepth: -1,
}

/**
 * Data-driven phase timeline.
 *
 * Phase transitions are gated on actual data availability:
 * - discovering → analyzing: only when selectedSkills.length > 0
 * - analyzing → generating: only when variants.length > 0
 *
 * Within-phase animations (revealing items one by one) are timer-driven.
 * If data hasn't arrived yet, the animation pauses and resumes when data changes.
 *
 * IMPORTANT: `data` is stored in a ref to avoid effect cleanup killing pending
 * timers on every streaming re-render. Only primitive-derived values (counts,
 * booleans) are used as effect dependencies.
 */
export function usePhaseTimeline(data: PlanData | null, autoPlay: boolean) {
  const autoPlayRef = useRef(autoPlay)
  autoPlayRef.current = autoPlay

  // Store data in ref so effects can read latest without depending on reference identity
  const dataRef = useRef(data)
  dataRef.current = data

  // Derived primitive flags for effect dependencies (stable across reference changes)
  const searchResultsCount = data?.searchResults.length ?? 0
  const selectedSkillsCount = data?.selectedSkills.length ?? 0
  const variantsCount = data?.variants.length ?? 0
  const hasData = searchResultsCount > 0 || selectedSkillsCount > 0 || variantsCount > 0

  const [state, setState] = useState<TimelineState>(() =>
    !autoPlay && data ? completeState(data) : IDLE_STATE,
  )

  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined)
  const startedRef = useRef(!autoPlay)

  const clear = () => {
    if (timerRef.current) clearTimeout(timerRef.current)
  }

  // Historical mode: jump to complete immediately (also handles autoPlay turning off mid-animation)
  useEffect(() => {
    const d = dataRef.current
    if (!d || autoPlay) return
    clear()
    startedRef.current = true // prevent animation from starting later
    logPlanEvent("init:complete", { autoPlay: false })
    setState(completeState(d))
  }, [hasData, autoPlay])

  // Start animation once when first meaningful data arrives
  useEffect(() => {
    if (!hasData || !autoPlay || startedRef.current) return

    startedRef.current = true
    clearPlanLog()
    logPlanEvent("init:start", {
      searchResults: searchResultsCount,
      selectedSkills: selectedSkillsCount,
      variants: variantsCount,
    })
    setState((s) => (s.phase === "idle" ? { ...s, phase: "discovering", discoverStep: "pool" } : s))
  }, [hasData, autoPlay, searchResultsCount, selectedSkillsCount, variantsCount])

  // Phase 1, step 1: show pool briefly then move to search
  useEffect(() => {
    if (state.phase !== "discovering" || state.discoverStep !== "pool" || !hasData) return
    logPlanEvent("phase:discovering", { step: "pool" })
    timerRef.current = setTimeout(() => {
      const d = dataRef.current
      logPlanEvent("discover:search", { totalSearchResults: d?.searchResults.length ?? 0 })
      setState((s) => ({ ...s, discoverStep: "search" }))
    }, POOL_DISPLAY_DURATION)
    return clear
  }, [state.phase, state.discoverStep, hasData])

  // Phase 1, step 2: highlight search results one by one
  useEffect(() => {
    if (state.phase !== "discovering" || state.discoverStep !== "search" || !hasData) return
    if (state.visibleSearchResults >= searchResultsCount) {
      // All current search results shown.
      if (selectedSkillsCount > 0) {
        // Advance to "select" step
        timerRef.current = setTimeout(() => {
          logPlanEvent("discover:select", { totalSelections: selectedSkillsCount })
          setState((s) => ({ ...s, discoverStep: "select" }))
        }, PHASE_PAUSE)
        return clear
      }
      if (variantsCount > 0) {
        // No skills selected but plan tree exists — skip directly to generating
        timerRef.current = setTimeout(() => {
          logPlanEvent("phase:generating", { skippedAnalysis: true })
          setState((s) => ({ ...s, phase: "generating", visibleDepth: 0 }))
        }, PHASE_PAUSE)
        return clear
      }
      // No data yet — pause. Will re-run when counts change.
      return
    }
    timerRef.current = setTimeout(() => {
      const d = dataRef.current
      const idx = state.visibleSearchResults
      logPlanEvent("discover:search:reveal", {
        index: idx,
        name: d?.searchResults[idx]?.name,
      })
      setState((s) => ({ ...s, visibleSearchResults: s.visibleSearchResults + 1 }))
    }, SKILL_APPEAR_INTERVAL)
    return clear
  }, [
    state.phase,
    state.discoverStep,
    state.visibleSearchResults,
    searchResultsCount,
    selectedSkillsCount,
    variantsCount,
    hasData,
  ])

  // Phase 1, step 3: highlight selections one by one, then transition to analyzing
  useEffect(() => {
    if (state.phase !== "discovering" || state.discoverStep !== "select" || !hasData) return
    if (state.visibleSelections >= selectedSkillsCount) {
      // All selections revealed — transition to analyzing
      timerRef.current = setTimeout(() => {
        logPlanEvent("phase:analyzing")
        setState((s) => ({ ...s, phase: "analyzing", expandingSkill: 0 }))
      }, PHASE_PAUSE)
      return clear
    }
    timerRef.current = setTimeout(() => {
      const d = dataRef.current
      const idx = state.visibleSelections
      logPlanEvent("discover:select:reveal", {
        index: idx,
        name: d?.selectedSkills[idx]?.name,
      })
      setState((s) => ({ ...s, visibleSelections: s.visibleSelections + 1 }))
    }, SKILL_APPEAR_INTERVAL)
    return clear
  }, [state.phase, state.discoverStep, state.visibleSelections, selectedSkillsCount, hasData])

  // Phase 2: expand skills sequentially, then transition to generating
  useEffect(() => {
    if (state.phase !== "analyzing" || !hasData) return
    if (state.expandingSkill >= selectedSkillsCount) {
      // All expanded. Gate: only advance to generating when plan tree data has arrived
      if (variantsCount > 0) {
        timerRef.current = setTimeout(() => {
          logPlanEvent("phase:generating")
          setState((s) => ({ ...s, phase: "generating", visibleDepth: 0 }))
        }, PHASE_PAUSE)
        return clear
      }
      // No variants yet — pause. Will re-run when variantsCount changes.
      return
    }
    timerRef.current = setTimeout(() => {
      const d = dataRef.current
      const idx = state.expandingSkill
      logPlanEvent("analyze:expand", {
        index: idx,
        name: d?.selectedSkills[idx]?.name,
      })
      setState((s) => ({
        ...s,
        expandedSkills: s.expandingSkill + 1,
        expandingSkill: s.expandingSkill + 1,
      }))
    }, SKILL_EXPAND_DURATION)
    return clear
  }, [state.phase, state.expandingSkill, selectedSkillsCount, variantsCount, hasData])

  // Phase 3: reveal tree level by level
  useEffect(() => {
    const d = dataRef.current
    if (state.phase !== "generating" || !d) return
    const maxDepth = getMaxDepth(d)
    if (state.visibleDepth > maxDepth) {
      timerRef.current = setTimeout(() => {
        logPlanEvent("phase:complete")
        setState((s) => ({ ...s, phase: "complete" }))
      }, PHASE_PAUSE)
      return clear
    }
    timerRef.current = setTimeout(() => {
      logPlanEvent("generate:depth", { depth: state.visibleDepth })
      setState((s) => ({ ...s, visibleDepth: s.visibleDepth + 1 }))
    }, TREE_LEVEL_INTERVAL)
    return clear
  }, [state.phase, state.visibleDepth, variantsCount])

  const jumpToComplete = useCallback(() => {
    clear()
    const d = dataRef.current
    if (!d) return
    logPlanEvent("action:skip")
    setState(completeState(d))
  }, [])

  return { ...state, jumpToComplete }
}

function getMaxDepth(data: PlanData): number {
  if (data.variants.length === 0) return 0
  let max = 0
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const walk = (node: { depth: number; children: any[] }) => {
    if (node.depth > max) max = node.depth
    for (const c of node.children) walk(c)
  }
  for (const v of data.variants) walk(v.root)
  return max
}
