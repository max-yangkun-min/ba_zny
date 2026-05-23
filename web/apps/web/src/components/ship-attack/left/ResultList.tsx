import { type SessionInfo, useSessionStore } from "@blade-hq/agent-kit/react"
import { MessageSquare } from "lucide-react"
import { useMemo } from "react"
import { ResultListItem } from "./ResultListItem"

/**
 * ship-attack v2 PR7：只展示 ship-attack 相关 session，不再按 `?skill=xxx`
 * 参数过滤。
 *
 * 过滤规则（覆盖 v1→v2 过渡）：
 * - `template_id === "ship_attack"`：v2 新建的 session（PR7 流程写入）
 * - `primary_skill_id != null`：v1 已绑定 skill 的老 session（历史兼容）
 *
 * 两类合并后按创建时间倒序显示，与全局 sessions 数组一致。
 */
function isShipAttackSession(session: SessionInfo): boolean {
  if (session.template_id === "ship_attack") return true
  if (session.primary_skill_id != null && session.primary_skill_id !== "") return true
  return false
}

export function ResultList() {
  const sessions = useSessionStore((s) => s.sessions)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const setActiveSession = useSessionStore((s) => s.setActiveSession)

  const shipAttackSessions = useMemo(
    () => sessions.filter(isShipAttackSession),
    [sessions],
  )

  if (shipAttackSessions.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-8 text-muted-foreground">
        <MessageSquare className="w-8 h-8 mb-2 opacity-50" />
        <p className="text-sm">暂无对话记录</p>
        <p className="text-xs mt-1">开始新对话后将在此显示</p>
      </div>
    )
  }

  return (
    <>
      {shipAttackSessions.map((s) => (
        <ResultListItem
          key={s.id}
          session={s}
          isActive={s.id === activeSessionId}
          onClick={() => setActiveSession(s.id)}
        />
      ))}
    </>
  )
}
