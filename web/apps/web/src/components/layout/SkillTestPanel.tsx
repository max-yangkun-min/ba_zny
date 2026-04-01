import { useSessionStore } from "@agent/core"
import { useState } from "react"

export function SkillTestPanel() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const [showTest, setShowTest] = useState(false)

  if (!activeSessionId) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-sm text-[hsl(var(--muted-foreground))]">
        <p>选择一个会话以测试 SKILL</p>
      </div>
    )
  }

  if (!showTest) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4">
        <p className="text-sm text-[hsl(var(--muted-foreground))]">Start testing SKILL</p>
        <button
          onClick={() => setShowTest(true)}
          className="px-4 py-2 rounded bg-blue-500 text-white hover:bg-blue-600 text-sm"
        >
          Open Test Environment
        </button>
      </div>
    )
  }

  return (
    <iframe
      src={`/skill_test/?test_session_id=${encodeURIComponent(activeSessionId)}`}
      className="w-full h-full border-none"
      title="SKILL Test"
    />
  )
}
