import type { BladeClient } from "../blade-client"
import { BladeApiError } from "../rest"

export type ChatGroupRole = "owner" | "editor" | "viewer"

export interface ChatGroup {
  id: string
  name: string
  instructions: string
  created_at: string
  updated_at: string
  session_count: number
  member_count: number
  role: ChatGroupRole
  initiator: "ui" | "sdk" | null
  workspace_path: string
}

export interface ChatGroupMember {
  user_id: string
  display_name: string | null
  username: string
  role: ChatGroupRole
  added_by: string
  added_at: string
}

export interface ChatGroupTask {
  id: string
  group_id: string
  number: number
  title: string
  description: string
  owner_user_id: string
  owner_display_name: string
  owner_left: boolean
  due_date: string | null
  status: "todo" | "doing" | "done"
  /** Only returned to the owner of this private session. */
  session_id: string | null
  can_open_session: boolean
  agent_started: boolean
  created_by: string
  created_at: string
  updated_at: string
}

export interface CreateChatGroupTask {
  title: string
  description?: string
  owner_user_id: string
  due_date?: string | null
  start_agent?: boolean
}

export interface UpdateChatGroupTask extends Partial<Omit<CreateChatGroupTask, "start_agent">> {
  status?: ChatGroupTask["status"]
}

export interface ChatGroupAsset {
  path: string
  is_dir: boolean
  size: number
  sha256: string
  submitted_by: string
  submitted_by_name: string
  session_id: string | null
  message: string
  updated_at: string
}

export interface ChatGroupAssetList {
  group_id: string
  items: ChatGroupAsset[]
}

export class ChatGroupsResource {
  constructor(private readonly client: BladeClient) {}

  private path(groupId: string): string {
    return `/api/chat-groups/${encodeURIComponent(groupId)}`
  }

  list(): Promise<ChatGroup[]> {
    return this.client.json("GET", "/api/chat-groups")
  }

  create(payload: { name: string; instructions?: string; initiator?: "ui" | "sdk" }): Promise<ChatGroup> {
    return this.client.json("POST", "/api/chat-groups", payload)
  }

  update(groupId: string, payload: { name?: string; instructions?: string }): Promise<ChatGroup> {
    return this.client.json("PATCH", this.path(groupId), payload)
  }

  delete(
    groupId: string,
    options?: { deleteWorkspace?: boolean },
  ): Promise<{ deleted: boolean; deleted_sessions: number }> {
    const query = options?.deleteWorkspace ? "?delete_workspace=true" : ""
    return this.client.json("DELETE", `${this.path(groupId)}${query}`)
  }

  listMembers(groupId: string): Promise<ChatGroupMember[]> {
    return this.client.json("GET", `${this.path(groupId)}/members`)
  }

  addMembers(groupId: string, userIds: string[], role: "editor" | "viewer"): Promise<ChatGroupMember[]> {
    return this.client.json("POST", `${this.path(groupId)}/members`, { user_ids: userIds, role })
  }

  updateMember(groupId: string, userId: string, role: "editor" | "viewer"): Promise<ChatGroupMember> {
    return this.client.json("PATCH", `${this.path(groupId)}/members/${encodeURIComponent(userId)}`, { role })
  }

  removeMember(groupId: string, userId: string): Promise<{ deleted: boolean }> {
    return this.client.json("DELETE", `${this.path(groupId)}/members/${encodeURIComponent(userId)}`)
  }

  listTasks(groupId: string): Promise<ChatGroupTask[]> {
    return this.client.json("GET", `${this.path(groupId)}/tasks`)
  }

  async createTask(groupId: string, payload: CreateChatGroupTask): Promise<ChatGroupTask> {
    try {
      return await this.client.json("POST", `${this.path(groupId)}/tasks`, payload)
    } catch (error) {
      // Startup errors retain the task and return structured detail. Preserve the
      // response for SDK callers while showing the service's actionable message.
      if (error instanceof BladeApiError && error.status === 502) {
        const data = await error.response
          .clone()
          .json()
          .catch(() => null)
        if (typeof data?.detail?.message === "string") error.message = data.detail.message
      }
      throw error
    }
  }

  updateTask(groupId: string, taskId: string, payload: UpdateChatGroupTask): Promise<ChatGroupTask> {
    return this.client.json("PATCH", `${this.path(groupId)}/tasks/${encodeURIComponent(taskId)}`, payload)
  }

  deleteTask(groupId: string, taskId: string): Promise<{ deleted: boolean }> {
    return this.client.json("DELETE", `${this.path(groupId)}/tasks/${encodeURIComponent(taskId)}`)
  }

  listAssets(groupId: string): Promise<ChatGroupAssetList> {
    return this.client.json("GET", `${this.path(groupId)}/assets`)
  }

  async readAsset(groupId: string, path: string, signal?: AbortSignal): Promise<Blob> {
    const response = await this.client.fetch(
      "GET",
      `${this.path(groupId)}/assets/file?${new URLSearchParams({ path })}`,
      { signal },
    )
    return response.blob()
  }

  /** Read at most the first 1 MiB. Full downloads continue to use readAsset. */
  async readAssetPreview(
    groupId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<{ blob: Blob; truncated: boolean }> {
    const limit = 1024 * 1024
    let response: Response
    try {
      response = await this.client.fetch(
        "GET",
        `${this.path(groupId)}/assets/file?${new URLSearchParams({ path })}`,
        { signal, headers: { Range: `bytes=0-${limit - 1}` } },
      )
    } catch (error) {
      // Some HTTP servers reject ranges on empty files; Go serves them as empty 200 responses.
      if (
        error instanceof BladeApiError && error.status === 416 &&
        error.response.headers.get("content-range") === "bytes */0"
      ) {
        await error.response.body?.cancel()
        return { blob: new Blob(), truncated: false }
      }
      throw error
    }
    const reader = response.body?.getReader()
    if (!reader) return { blob: new Blob(), truncated: false }
    const chunks: Uint8Array<ArrayBuffer>[] = []
    let bytes = 0
    let ended = false
    let overflow = false
    try {
      while (bytes < limit) {
        signal?.throwIfAborted()
        const { done, value } = await reader.read()
        if (done) {
          ended = true
          break
        }
        const remaining = limit - bytes
        overflow = value.byteLength > remaining
        // Copy only the retained prefix; a view could keep a large backing buffer alive.
        const chunk = value.slice(0, remaining)
        chunks.push(chunk)
        bytes += chunk.byteLength
      }
      signal?.throwIfAborted()
    } finally {
      // Cap even a server/proxy that ignores Range, and stop further network reads.
      if (!ended) await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
    const range = response.headers.get("content-range")?.match(/^bytes 0-\d+\/(\d+)$/)
    const length = response.headers.get("content-length")
    const total = range
      ? Number(range[1])
      : response.status === 200 && length && !response.headers.has("content-encoding") ? Number(length) : null
    return {
      blob: new Blob(chunks, { type: response.headers.get("content-type") ?? "" }),
      truncated: overflow || (total !== null && Number.isFinite(total) ? total > bytes : !ended),
    }
  }

  async uploadAsset(
    groupId: string,
    file: File,
    path: string,
    message = "",
  ): Promise<{ file: ChatGroupAsset }> {
    const form = new FormData()
    form.append("file", file)
    form.append("message", message)
    const response = await this.client.formData(
      "POST",
      `${this.path(groupId)}/assets/upload?${new URLSearchParams({ path })}`,
      form,
    )
    return response.json()
  }

  createAssetFolder(groupId: string, path: string): Promise<{ file: ChatGroupAsset }> {
    return this.client.json("POST", `${this.path(groupId)}/assets/folders`, { path })
  }

  deleteAsset(groupId: string, path: string): Promise<{ deleted: boolean }> {
    return this.client.json("DELETE", `${this.path(groupId)}/assets/file?${new URLSearchParams({ path })}`)
  }

  submitSessionAsset(payload: {
    session_id: string
    path: string
    target_path: string
    message?: string
  }): Promise<{ file: ChatGroupAsset }> {
    return this.client.json("POST", "/api/topic-agent/files/submit", payload)
  }
}
