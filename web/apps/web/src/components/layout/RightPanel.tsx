import { useSessionStore, useUiStore } from "@agent/core"
import { useState } from "react"
import { PreviewPanel } from "../preview/PreviewPanel"
import { ActivityPanel } from "../runtime/ActivityPanel"
import { BackgroundTaskPanel } from "../runtime/BackgroundTaskPanel"
import { SkillBrowser } from "../skill/SkillBrowser"

export function RightPanel() {
  const [tab, setTab] = useState<"preview" | "activity" | "background" | "skills">("activity")
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const artifacts = useUiStore((s) => s.artifacts)
  const activeIndex = useUiStore((s) => s.activeArtifactIndex)
  const target = artifacts[activeIndex] ?? null

  if (!activeSessionId && tab !== "skills") {
    return (
      <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
        <div className="grid grid-cols-4 border-b border-[hsl(var(--border))]">
          {[
            ["activity", "Activity"],
            ["background", "Background"],
            ["skills", "Skills"],
            ["preview", "Preview"],
          ].map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id as typeof tab)}
              className={`px-2 py-2 text-xs transition-colors ${
                tab === id
                  ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex flex-1 items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
          <p>Select a session to inspect details.</p>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      <div className="grid grid-cols-4 border-b border-[hsl(var(--border))]">
        {[
          ["activity", "Activity"],
          ["background", "Background"],
          ["skills", "Skills"],
          ["preview", "Preview"],
        ].map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id as typeof tab)}
            className={`px-2 py-2 text-xs transition-colors ${
              tab === id
                ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))]"
                : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1">
        {tab === "activity" && activeSessionId && <ActivityPanel sessionId={activeSessionId} />}
        {tab === "background" && activeSessionId && (
          <BackgroundTaskPanel sessionId={activeSessionId} />
        )}
        {tab === "skills" && <SkillBrowser />}
        {tab === "preview" &&
          (target ? (
            <PreviewPanel artifacts={artifacts} activeIndex={activeIndex} />
          ) : (
            <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
              <p>No preview</p>
            </div>
          ))}
      </div>
    </div>
  )
}
