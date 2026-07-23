interface SessionCreator {
  createSessionWithRequest(request: {
    intent: string
    solution_id: string
  }): Promise<{ session_id: string }>
}

export function createSkillExtractionSession(sessionsApi: SessionCreator) {
  return sessionsApi.createSessionWithRequest({
    intent: "技能提取",
    solution_id: "skill_editor",
  })
}
