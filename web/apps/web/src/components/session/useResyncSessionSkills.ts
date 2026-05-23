import { skillsApi } from "@blade-hq/agent-kit/react"
import { useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { toast } from "sonner"

export function useResyncSessionSkills(sessionId: string | null) {
  const queryClient = useQueryClient()
  const [isResyncing, setIsResyncing] = useState(false)

  const resync = async () => {
    if (!sessionId || isResyncing) {
      return
    }

    setIsResyncing(true)
    try {
      const result = await skillsApi.resyncSkills(sessionId)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["session-skills", sessionId] }),
        queryClient.invalidateQueries({ queryKey: ["skill-stats", sessionId] }),
      ])
      if (result.detail === "no skill source configured") {
        toast.error("未配置技能源目录")
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes("skill registry disabled")) {
        toast.error("技能中心未启用，当前为离线模式")
      } else {
        toast.error("技能同步失败，请重试")
      }
    } finally {
      setIsResyncing(false)
    }
  }

  return {
    isResyncing,
    resync,
  }
}
