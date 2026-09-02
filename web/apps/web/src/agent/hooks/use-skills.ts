import { useQuery } from "@tanstack/react-query"
import { listSkills } from "../api/skills"
import type { SkillSummary } from "../schemas/skill"

const EMPTY_SKILLS: SkillSummary[] = []

export function useSkills() {
  const {
    data = EMPTY_SKILLS,
    isLoading: loading,
    error,
    refetch,
  } = useQuery({
    queryKey: ["skills"],
    queryFn: ({ signal }) => listSkills({ signal }),
  })
  return { data, loading, error, refetch }
}
