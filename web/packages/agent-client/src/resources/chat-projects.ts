import type { BladeClient } from "../blade-client"

export interface ChatProject {
  id: string
  name: string
  instructions: string
  created_at: string
  updated_at: string
  session_count: number
}

export class ChatProjectsResource {
  constructor(private readonly client: BladeClient) {}

  list(): Promise<ChatProject[]> {
    return this.client.json("GET", "/api/chat-projects")
  }

  create(payload: { name: string; instructions?: string }): Promise<ChatProject> {
    return this.client.json("POST", "/api/chat-projects", payload)
  }

  update(projectId: string, payload: { name?: string; instructions?: string }): Promise<ChatProject> {
    return this.client.json("PATCH", `/api/chat-projects/${encodeURIComponent(projectId)}`, payload)
  }

  delete(projectId: string): Promise<{ deleted: boolean; deleted_sessions: number }> {
    return this.client.json("DELETE", `/api/chat-projects/${encodeURIComponent(projectId)}`)
  }

}
