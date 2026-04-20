import { skillsApi, useSessionStore, type SkillDetail } from "@agent/core"
import { useQuery } from "@tanstack/react-query"

/**
 * 为什么要这个结构：ship-attack 页面当前阶段只支持"专用单 skill session"。
 * 长度 = 0 或 > 1 属于本期预期拒绝的场景（非系统异常），UI 用信息性 banner
 * 提示用户，不用红色错误样式。
 */
export type UnsupportedReason =
  | { kind: "no_skill"; message: string }
  | { kind: "multiple_skills"; count: number; message: string }

export interface SessionSkillMeta {
  skill: SkillDetail | undefined
  unsupported: UnsupportedReason | null
  isLoading: boolean
}

export function useSessionSkillMeta(): SessionSkillMeta {
  const sessionId = useSessionStore((s) => s.activeSessionId)

  const sessionSkillsQuery = useQuery({
    queryKey: ["session-skills", sessionId],
    queryFn: ({ signal }) => skillsApi.listSessionSkills(sessionId!, { signal }),
    enabled: !!sessionId,
  })

  const skills = sessionSkillsQuery.data
  const primarySkillId = skills?.length === 1 ? skills[0].skill_id : null

  const unsupported: UnsupportedReason | null =
    skills == null
      ? null
      : skills.length === 0
        ? {
            kind: "no_skill",
            message:
              "本 session 还没有绑定 skill。ship-attack 页面目前只支持绑定一个 skill 的 session。",
          }
        : skills.length > 1
          ? {
              kind: "multiple_skills",
              count: skills.length,
              message: `本 session 绑定了 ${skills.length} 个 skill，ship-attack 页面目前仅支持专用单 skill session。请新建 session 并只绑定一个 skill。`,
            }
          : null

  const detailQuery = useQuery({
    queryKey: ["skill-detail", primarySkillId],
    queryFn: ({ signal }) => skillsApi.getSkill(primarySkillId!, { signal }),
    enabled: !!primarySkillId,
  })

  return {
    skill: detailQuery.data,
    unsupported,
    isLoading: sessionSkillsQuery.isLoading || detailQuery.isLoading,
  }
}
