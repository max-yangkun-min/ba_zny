import { useEffect, useState } from "react"

export interface CaseDemoEvent {
  role: "user" | "assistant"
  content: string
  step?: string
}

export interface CaseDemoPlayerProps {
  events: readonly CaseDemoEvent[]
}

/** Plays a published recording using only local state. */
export function CaseDemoPlayer({ events }: CaseDemoPlayerProps) {
  const [count, setCount] = useState(1)
  const [playing, setPlaying] = useState(true)
  const [speed, setSpeed] = useState(2)

  useEffect(() => {
    if (!playing || count >= events.length) return
    const timer = window.setTimeout(() => setCount((current) => current + 1), 1000 / speed)
    return () => window.clearTimeout(timer)
  }, [count, events.length, playing, speed])

  if (!events.length) return <p className="p-4 text-sm text-muted-foreground">暂无演示记录</p>

  const finished = count >= events.length
  return (
    <div className="flex min-h-0 flex-col">
      <ol aria-label="演示记录" className="max-h-[50vh] space-y-3 overflow-auto px-1 py-3">
        {events.slice(0, count).map((event, index) => (
          // The recording order is fixed for this mounted player.
          <li key={index} className={event.role === "user" ? "ml-8 rounded-lg bg-muted p-3" : "mr-8 px-3"}>
            <span className="text-xs font-medium text-muted-foreground">{event.role === "user" ? "用户" : "智能体"}</span>
            {event.step && <p className="mt-1 text-sm text-muted-foreground">{event.step}</p>}
            {event.content && <p className="mt-1 whitespace-pre-wrap break-words text-sm">{event.content}</p>}
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap items-center gap-3 border-t px-1 pt-3 text-xs">
        <button type="button" disabled={finished} onClick={() => setPlaying(!playing)}>{playing && !finished ? "暂停" : "继续"}</button>
        <button type="button" onClick={() => { setCount(1); setPlaying(true) }}>重播</button>
        <span>{Math.min(count, events.length)} / {events.length}</span>
        {[1, 2, 5].map((value) => (
          <button key={value} type="button" className="rounded px-1 py-0.5 aria-pressed:bg-muted"
            aria-pressed={speed === value} onClick={() => setSpeed(value)}>{value}×</button>
        ))}
      </div>
    </div>
  )
}
