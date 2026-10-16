
export interface PlanTimelineEvent {
  ts: string
  elapsed: number
  event: string
  data?: Record<string, unknown>
}

let events: PlanTimelineEvent[] = []
let startTime: number | null = null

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
