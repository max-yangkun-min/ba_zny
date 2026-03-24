import { useEffect, useState } from "react"
import { listSkills } from "../api/skills"
import type { SkillSummary } from "../schemas/skill"

export type SkillsStatus = "loading" | "connected" | "error"

export function useSkills() {
  const [skills, setSkills] = useState<SkillSummary[]>([])
  const [status, setStatus] = useState<SkillsStatus>("loading")

  useEffect(() => {
    listSkills()
      .then((data) => {
        setSkills(data)
        setStatus("connected")
      })
      .catch(() => {
        setSkills([])
        setStatus("error")
      })
  }, [])

  return { skills, status, count: skills.length }
}
