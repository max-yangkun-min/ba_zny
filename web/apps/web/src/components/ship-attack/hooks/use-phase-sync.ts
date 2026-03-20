import { useChatStore, useTaskStore, type ChatMessage, type Task } from "@agent/core"
import { type RefObject, useEffect, useMemo, useRef } from "react"
import { computeGroups } from "../../task/task-hierarchy"
import type { PhaseInfo } from "../store"
import { useShipAttackStore } from "../store"
import { useOutputFiles } from "./use-output-files"

const EMPTY_MESSAGES: ChatMessage[] = []
const EMPTY_TASKS: Task[] = []

/**
 * Assign each message to a phase based on loop_name matching task skills.
 * Returns an array where index = message index, value = phase index (or -1 if unmatched).
 */
function assignMessagesToPhases(
  messages: ChatMessage[],
  phases: { skills: Set<string> }[],
): number[] {
  const assignments = new Array<number>(messages.length).fill(-1)

  for (let mi = 0; mi < messages.length; mi++) {
    const loopName = messages[mi].loop_name ?? "root"
    for (let pi = 0; pi < phases.length; pi++) {
      if (phases[pi].skills.size > 0 && phases[pi].skills.has(loopName)) {
        assignments[mi] = pi
        break
      }
    }
  }

  // Fallback: for unassigned messages, distribute by even partitions
  const unassignedCount = assignments.filter((a) => a === -1).length
  if (unassignedCount > 0 && phases.length > 0) {
    const hasAnyMatch = assignments.some((a) => a !== -1)
    if (!hasAnyMatch) {
      // No skill-based matches at all — distribute evenly
      const perPhase = Math.ceil(messages.length / phases.length)
      for (let mi = 0; mi < messages.length; mi++) {
        assignments[mi] = Math.min(Math.floor(mi / perPhase), phases.length - 1)
      }
    }
  }

  return assignments
}

export function usePhaseSync(
  sessionId: string | null,
  scrollContainerRef: RefObject<HTMLElement | null>,
) {
  const messages = useChatStore((s) =>
    sessionId ? (s.messages[sessionId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
  )
  const tasks = useTaskStore((s) =>
    sessionId ? (s.tasks[sessionId] ?? EMPTY_TASKS) : EMPTY_TASKS,
  )
  const setPhases = useShipAttackStore((s) => s.setPhases)
  const setActivePhaseIndex = useShipAttackStore((s) => s.setActivePhaseIndex)
  const stepFiles = useOutputFiles(sessionId)

  // Compute task groups → phases
  const taskGroups = useMemo(() => computeGroups(tasks), [tasks])

  // Build phase skill sets for matching
  const phaseSkillSets = useMemo(
    () =>
      taskGroups.map((group) => ({
        skills: new Set<string>([
          ...group.root.skills,
          ...group.children.flatMap((c) => c.skills),
        ]),
      })),
    [taskGroups],
  )

  // Assign messages to phases
  const messagePhaseMap = useMemo(
    () => assignMessagesToPhases(messages, phaseSkillSets),
    [messages, phaseSkillSets],
  )

  // Build PhaseInfo[]
  const phases = useMemo<PhaseInfo[]>(() => {
    if (taskGroups.length === 0) return []

    return taskGroups.map((group, idx) => {
      // Find the first message assigned to this phase
      let messageStartIndex = -1
      for (let i = 0; i < messagePhaseMap.length; i++) {
        if (messagePhaseMap[i] === idx) {
          messageStartIndex = i
          break
        }
      }

      return {
        phaseNumber: String(idx + 1),
        phaseTitle: group.root.goal,
        status: group.groupStatus,
        messageStartIndex,
        files: stepFiles.get(idx + 1) ?? [],
      }
    })
  }, [taskGroups, messagePhaseMap, stepFiles])

  // Sync phases to store
  useEffect(() => {
    setPhases(phases)
  }, [phases, setPhases])

  // Scroll-based active phase detection
  const rafRef = useRef<number>(0)

  useEffect(() => {
    const wrapper = scrollContainerRef.current
    if (!wrapper || phases.length === 0) return

    // MessageList renders its own scroll container with overflow-y-auto.
    // Find the actual scrollable element inside our wrapper.
    const container =
      wrapper.querySelector<HTMLElement>(".overflow-y-auto") ?? wrapper
    if (!container) return

    const handleScroll = () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      rafRef.current = requestAnimationFrame(() => {
        const containerTop = container.getBoundingClientRect().top

        // MessageList renders messages inside .msg-animate divs
        const msgElements = container.querySelectorAll<HTMLElement>(".msg-animate")
        if (msgElements.length === 0) return

        // Find which msg-animate element is currently visible near the top of the scroll area
        let visibleMsgIndex = 0
        for (let i = 0; i < msgElements.length; i++) {
          const rect = msgElements[i].getBoundingClientRect()
          if (rect.bottom > containerTop + 60) {
            visibleMsgIndex = i
            break
          }
        }

        // Map visible element index to a message index via proportion
        // (msg-animate elements group messages by loop, so they're not 1:1)
        const proportion =
          msgElements.length > 1 ? visibleMsgIndex / (msgElements.length - 1) : 0
        const msgIndex = Math.round(proportion * Math.max(messages.length - 1, 0))

        // Find which phase this message belongs to
        if (msgIndex >= 0 && msgIndex < messagePhaseMap.length) {
          const phaseIdx = messagePhaseMap[msgIndex]
          if (phaseIdx >= 0) {
            setActivePhaseIndex(phaseIdx)
            return
          }
        }

        // Fallback: use scroll position proportion
        const scrollProportion =
          container.scrollHeight > container.clientHeight
            ? container.scrollTop / (container.scrollHeight - container.clientHeight)
            : 0
        const fallbackPhase = Math.min(
          Math.floor(scrollProportion * phases.length),
          phases.length - 1,
        )
        setActivePhaseIndex(fallbackPhase)
      })
    }

    container.addEventListener("scroll", handleScroll, { passive: true })
    // Initial check
    handleScroll()

    return () => {
      container.removeEventListener("scroll", handleScroll)
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
    }
  }, [scrollContainerRef, phases, messages, messagePhaseMap, setActivePhaseIndex])
}
