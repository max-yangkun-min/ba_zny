import { useCallback, useMemo } from "react"
import { useRenderModeStore } from "../../stores/render-mode-store"
import { visibleSkillIds, visibleSkills } from "@blade-hq/agent-react/internal"
import { useQuery } from "@tanstack/react-query"
import { listSkills } from "../api/skills"
import type { SkillSummary } from "../schemas/skill"

const EMPTY_SKILLS: SkillSummary[] = []

export function useSkills() {
  const mode = useRenderModeStore((state) => state.renderMode)
  const {
    data = EMPTY_SKILLS,
    isLoading: loading,
    error,
    refetch,
  } = useSkillCatalog()
  const visible = useMemo(() => visibleSkills(data, mode), [data, mode])
  return { data: visible, loading, error, refetch }
}

function useSkillCatalog() {
  return useQuery({
    queryKey: ["skills"],
    queryFn: ({ signal }) => listSkills({ signal }),
  })
}

/** Filter saved references for display; callers keep the original IDs for saving. */
export function useSkillIdFilter() {
  const mode = useRenderModeStore((state) => state.renderMode)
  const { data } = useSkillCatalog()
  return useCallback((ids: readonly string[]) => visibleSkillIds(ids, data, mode), [data, mode])
}
