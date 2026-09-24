import type { AgentBoardSession } from "@/components/agent-board/api/types"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@blade-hq/ui/composites/select"

/** 窄屏（≤900px、非手机）时顶部的对话切换条：选对话、新建、在对话与成果之间切换。 */
export function CompactSessionBar({
  sessions,
  activeSessionId,
  loading,
  showingResults,
  getSessionTitle,
  onSelectSession,
  onCreateConversation,
  onToggleResults,
}: {
  sessions: AgentBoardSession[]
  activeSessionId: string | null
  loading: boolean
  showingResults: boolean
  getSessionTitle: (session: AgentBoardSession) => string
  onSelectSession: (sessionId: string) => void
  onCreateConversation: () => void
  onToggleResults: () => void
}) {
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-border bg-card px-3 py-2">
      <Select
        value={activeSessionId ?? ""}
        disabled={loading || sessions.length === 0}
        onValueChange={(value) => {
          if (value) onSelectSession(value)
        }}
      >
        <SelectTrigger
          aria-label="选择项目对话"
          className="min-w-0 flex-1 rounded-[8px] border-border bg-background px-2.5 text-[13px] data-[size=default]:h-9 dark:bg-background dark:hover:bg-background"
        >
          <SelectValue placeholder={loading ? "加载项目对话中..." : "还没有项目对话"} />
        </SelectTrigger>
        <SelectContent position="popper" align="start">
          {sessions.map((session) => (
            <SelectItem key={session.session_id} value={session.session_id} className="text-[13px]">
              {getSessionTitle(session)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <button
        type="button"
        className="h-9 rounded-[8px] border border-border px-3 text-[13px] font-medium"
        onClick={onCreateConversation}
      >
        新建
      </button>
      <button
        type="button"
        className="h-9 rounded-[8px] border border-border px-3 text-[13px] font-medium"
        onClick={onToggleResults}
      >
        {showingResults ? "对话" : "成果"}
      </button>
    </div>
  )
}
