import { useQuery } from "@tanstack/react-query"
import { getGlobalSkillStats, type GlobalSkillStats } from "../api/skills"

const EMPTY: GlobalSkillStats = {
  remote_configured: false,
  remote_connected: false,
  installed_skill_count: 0,
}

export function useGlobalSkillStats() {
  const query = useQuery({
    queryKey: ["global-skill-stats"],
    queryFn: ({ signal }) => getGlobalSkillStats({ signal }),
    refetchInterval: 300_000,
  })

  return {
    data: query.data ?? EMPTY,
    loading: query.isLoading,
    error: query.error,
  }
}
