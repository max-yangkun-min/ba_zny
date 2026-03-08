import { useSessionStore, useUiStore } from "@agent/core"
import { useState } from "react"
import { PreviewPanel } from "../preview/PreviewPanel"
import { ActivityPanel } from "../runtime/ActivityPanel"
import { BackgroundTaskPanel } from "../runtime/BackgroundTaskPanel"
import { SkillBrowser } from "../skill/SkillBrowser"

type TabId = "activity" | "background" | "skills" | "preview"

const TABS: [TabId, string][] = [
  ["activity", "活动日志"],
  ["background", "后台任务"],
  ["skills", "技能"],
  ["preview", "预览"],
]

function TabBar({ tab, setTab }: { tab: TabId; setTab: (t: TabId) => void }) {
  return (
    <div className="grid grid-cols-4 border-b border-[hsl(var(--border))]">
      {TABS.map(([id, label]) => (
        <button
          key={id}
          type="button"
          onClick={() => setTab(id)}
          className={`px-2 py-2 text-xs font-medium transition-colors ${
            tab === id
              ? "border-b-2 border-[hsl(var(--primary))] text-[hsl(var(--foreground))]"
              : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  )
}

export function RightPanel() {
  const [tab, setTab] = useState<TabId>("activity")
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const artifacts = useUiStore((s) => s.artifacts)
  const activeIndex = useUiStore((s) => s.activeArtifactIndex)
  const target = artifacts[activeIndex] ?? null

  const needsSession = tab !== "skills" && tab !== "preview" && !activeSessionId

  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      <TabBar tab={tab} setTab={setTab} />
      <div className="min-h-0 flex-1">
        {needsSession ? (
          <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
            <p>选择一个会话以查看详情</p>
          </div>
        ) : (
          <>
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
                  <p>暂无预览</p>
                </div>
              ))}
          </>
        )}
      </div>
    </div>
  )
}
