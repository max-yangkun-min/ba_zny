import type { BladeClient } from "../blade-client"

export interface ChatGroup {
  id: string
  name: string
  instructions: string
  created_at: string
  updated_at: string
  session_count: number
  initiator: "ui" | "sdk" | null
  workspace_path: string
}

export class ChatGroupsResource {
  constructor(private readonly client: BladeClient) {}

  list(): Promise<ChatGroup[]> {
    return this.client.json("GET", "/api/chat-groups")
  }

  create(payload: { name: string; instructions?: string; initiator?: "ui" | "sdk" }): Promise<ChatGroup> {
    return this.client.json("POST", "/api/chat-groups", payload)
  }

  update(groupId: string, payload: { name?: string; instructions?: string }): Promise<ChatGroup> {
    return this.client.json("PATCH", `/api/chat-groups/${encodeURIComponent(groupId)}`, payload)
  }

  delete(groupId: string, options?: { deleteWorkspace?: boolean }): Promise<{ deleted: boolean; deleted_sessions: number }> {
    const query = options?.deleteWorkspace ? "?delete_workspace=true" : ""
    return this.client.json("DELETE", `/api/chat-groups/${encodeURIComponent(groupId)}${query}`)
  }

}
