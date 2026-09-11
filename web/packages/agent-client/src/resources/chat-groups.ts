import type { BladeClient } from "../blade-client"

export interface ChatGroup {
  id: string
  name: string
  instructions: string
  created_at: string
  updated_at: string
  session_count: number
}

export class ChatGroupsResource {
  constructor(private readonly client: BladeClient) {}

  list(): Promise<ChatGroup[]> {
    return this.client.json("GET", "/api/chat-groups")
  }

  create(payload: { name: string; instructions?: string }): Promise<ChatGroup> {
    return this.client.json("POST", "/api/chat-groups", payload)
  }

  update(groupId: string, payload: { name?: string; instructions?: string }): Promise<ChatGroup> {
    return this.client.json("PATCH", `/api/chat-groups/${encodeURIComponent(groupId)}`, payload)
  }

  delete(groupId: string): Promise<{ deleted: boolean; deleted_sessions: number }> {
    return this.client.json("DELETE", `/api/chat-groups/${encodeURIComponent(groupId)}`)
  }

}

/** @deprecated 旧名，改用 ChatGroup。 */
export type ChatProject = ChatGroup

/** @deprecated 旧名，改用 ChatGroupsResource。 */
export { ChatGroupsResource as ChatProjectsResource }
