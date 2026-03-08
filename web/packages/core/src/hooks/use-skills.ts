import { useEffect, useState } from "react"
import { listSkills } from "../api/skills"
import type { SkillSummary } from "../schemas/skill"

export function useSkills() {
  const [skills, setSkills] = useState<SkillSummary[]>([])

  useEffect(() => {
    listSkills()
      .then(setSkills)
      .catch(() => {})
  }, [])

  return skills
}
