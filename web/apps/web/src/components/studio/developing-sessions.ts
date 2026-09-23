import { sessionsApi, skillDisplayName, type SessionInfo } from "@/agent"

export interface DevelopingSkillItem {
  id: string
  title: string
  status: SessionInfo["status"]
  createdAt: string
  updatedAt: string
}

export async function loadDevelopingSessions({
  templatePrefix,
  solutionId,
  untitledLabel,
}: {
  templatePrefix?: string
  solutionId?: string
  untitledLabel: string
}): Promise<DevelopingSkillItem[]> {
  const [primarySessions, legacySkillSessions] = await Promise.all([
    sessionsApi.listSessions(templatePrefix, solutionId),
    sessionsApi.listSessionsWithSkillData(),
  ])
  const merged = new Map<string, DevelopingSkillItem>()
  const titleFor = (session: SessionInfo, fallback?: string) =>
    fallback?.trim() || session.intent.trim() || untitledLabel

  for (const session of primarySessions) {
    merged.set(session.id, {
      id: session.id,
      title: titleFor(session),
      status: session.status,
      createdAt: session.created_at,
      updatedAt: session.updated_at,
    })
  }

  for (const item of legacySkillSessions) {
    // Solution 列表不能混入同样带 skill_data 的 Skill Editor 会话。
    if (solutionId && item.session.solution_id !== solutionId) continue
    const existing = merged.get(item.session.id)
    merged.set(item.session.id, {
      id: item.session.id,
      title: titleFor(
        item.session,
        skillDisplayName({ skill_id: item.skill_id, display_name: item.display_name }) ||
          existing?.title,
      ),
      status: item.session.status,
      createdAt: item.session.created_at,
      updatedAt: item.session.updated_at,
    })
  }

  return Array.from(merged.values()).sort(
    (left, right) => new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime(),
  )
}
