/**
 * Debug logger for Plan timeline events.
 * Stores events in memory with timestamps for debugging animation timing
 * in real conversation environments.
 *
 * Events are stored in window.__planTimelineLog and can be exported as JSON.
 */

export interface PlanTimelineEvent {
  /** ISO timestamp */
  ts: string
  /** Milliseconds since first event in this session */
  elapsed: number
  /** Event type */
  event: string
  /** Additional data */
  data?: Record<string, unknown>
}

let events: PlanTimelineEvent[] = []
let startTime: number | null = null

/** Set to true to enable console logging. Defaults to true in dev (localhost). */
const verbose =
  typeof window !== "undefined" &&
  (window.location?.hostname === "localhost" || window.location?.hostname === "127.0.0.1")

export function logPlanEvent(event: string, data?: Record<string, unknown>) {
  const now = Date.now()
  if (startTime === null) startTime = now

  const entry: PlanTimelineEvent = {
    ts: new Date(now).toISOString(),
    elapsed: now - startTime,
    event,
    data,
  }
  events.push(entry)

  if (verbose) {
    // Store on window for devtools access
    ;(window as unknown as Record<string, unknown>).__planTimelineLog = events
    console.log(`[PlanTimeline] +${entry.elapsed}ms ${event}`, data ?? "")
  }
}

export function clearPlanLog() {
  events = []
  startTime = null
}

export function exportPlanLog(): PlanTimelineEvent[] {
  return [...events]
}

export function downloadPlanLog() {
  const blob = new Blob([JSON.stringify(events, null, 2)], { type: "application/json" })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = `plan-timeline-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.json`
  a.click()
  URL.revokeObjectURL(url)
}
