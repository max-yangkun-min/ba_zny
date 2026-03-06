import { useRuntimeStore } from "@agent/core"

const EMPTY_EVENTS: Array<{
  id: string
  sessionId: string
  type: string
  title: string
  status: "info" | "running" | "done" | "error"
  timestamp: string
  loopName?: string
  detail?: string
}> = []

export function ActivityPanel({ sessionId }: { sessionId: string }) {
  const events = useRuntimeStore((s) => s.events[sessionId] ?? EMPTY_EVENTS)

  if (events.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-sm text-[hsl(var(--muted-foreground))]">
        <p>No runtime activity yet.</p>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col overflow-y-auto px-3 py-3">
      <div className="flex flex-col gap-2">
        {[...events].reverse().map((event) => (
          <div
            key={event.id}
            className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2.5"
          >
            <div className="flex items-center gap-2">
              <span className="rounded-full bg-[hsl(var(--accent))] px-2 py-0.5 text-[10px] uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
                {event.status}
              </span>
              <span className="text-xs font-medium text-[hsl(var(--foreground))]">
                {event.title}
              </span>
            </div>
            {event.detail && (
              <p className="mt-1.5 whitespace-pre-wrap text-xs text-[hsl(var(--muted-foreground))]">
                {event.detail}
              </p>
            )}
            <div className="mt-2 text-[10px] text-[hsl(var(--muted-foreground))]">
              {event.loopName ? `${event.loopName} · ` : ""}
              {new Date(event.timestamp).toLocaleTimeString()}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
