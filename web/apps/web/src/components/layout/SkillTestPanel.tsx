import { apiFetch, useSessionStore } from "@/agent"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useState } from "react"
import { skillInfoQueryOptions } from "@/components/skill-editor/skill-info-query"
import { queryKeys } from "@/lib/query-keys"

export function SkillTestPanel() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const queryClient = useQueryClient()
  const [testSessionId, setTestSessionId] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!activeSessionId) {
      setTestSessionId(null)
      setError(null)
      return
    }

    const initializeTestSession = async () => {
      setIsLoading(true)
      setError(null)

      try {
        // 读 skill-info 里的测试会话 ID：与左侧面板共用缓存，新鲜时不再发请求。
        const skillInfo = await queryClient.fetchQuery(skillInfoQueryOptions(activeSessionId))

        let currentTestSessionId = skillInfo?.skill_test_session_id ?? undefined
        let wasJustCreated = false

        // If test session doesn't exist, create one
        if (!currentTestSessionId) {
          const createResponse = (await apiFetch(
            `/api/sessions/${encodeURIComponent(activeSessionId)}/create-skill-test-session`,
            { method: "POST", body: JSON.stringify({}) }
          )) as { test_session_id: string }
          currentTestSessionId = createResponse.test_session_id
          wasJustCreated = true
        }

        setTestSessionId(currentTestSessionId)

        // 让左侧工作区面板拿到 skill_test_session_id 后渲染出
        // "SKILL 测试工作区" tab。仅在新建时才需要 invalidate，
        // 复用现有 session 时左面板的 skill-info 查询已经包含它。
        if (wasJustCreated) {
          queryClient.invalidateQueries({
            queryKey: queryKeys.sessions.skillInfo(activeSessionId),
          })
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to open test environment")
        console.error("Error opening test environment:", err)
      } finally {
        setIsLoading(false)
      }
    }

    initializeTestSession()
  }, [activeSessionId, queryClient])

  if (!activeSessionId) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-sm text-[hsl(var(--muted-foreground))]">
        <p>选择一个会话以测试 SKILL</p>
      </div>
    )
  }

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <p className="text-sm text-[hsl(var(--muted-foreground))]">加载测试环境中...</p>
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 px-6">
        <p className="text-sm text-[hsl(var(--swf-danger))]">{error}</p>
      </div>
    )
  }

  if (!testSessionId) {
    return (
      <div className="flex h-full items-center justify-center">
        <p className="text-sm text-[hsl(var(--muted-foreground))]">准备测试环境中...</p>
      </div>
    )
  }

  return (
    <iframe
      src={`/skill_test/?source_session_id=${encodeURIComponent(activeSessionId)}&session_id=${encodeURIComponent(testSessionId)}&embed=1`}
      className="h-full w-full border-0 border-t border-[hsl(var(--border))]"
      title="SKILL Test"
    />
  )
}
