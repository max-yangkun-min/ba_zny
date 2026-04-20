import { useQuery } from "@tanstack/react-query"
import { getSkillStats } from "../api/skills"
import type { SkillStats } from "../schemas/skill"

const EMPTY_SKILL_STATS: SkillStats = {
  loaded_skill_count: 0,
  loaded_skill_names: [],
  remote_configured: false,
  remote_connected: false,
  installed_skill_count: 0,
}

export function useSkillStats(sessionId: string | null | undefined) {
  const query = useQuery({
    queryKey: ["skill-stats", sessionId],
    queryFn: ({ signal }) => getSkillStats(sessionId!, { signal }),
    enabled: Boolean(sessionId),
    refetchInterval: 300_000,
  })

  return {
    data: query.data ?? EMPTY_SKILL_STATS,
    loading: query.isLoading,
    error: query.error,
    refetch: query.refetch,
  }
}
