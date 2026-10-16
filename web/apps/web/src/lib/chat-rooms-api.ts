import { apiFetch } from "@/agent"

export interface ChatRoom {
  id: string
  name: string
  created_by: string
  created_at: string
  updated_at: string
}

export interface ChatRoomMember {
  id: string
  kind: "user" | "agent"
  display_name: string
  source_name: string
  avatar_url: string
  icon: string
  owner_user_id: string
  owner_display_name: string
  delivery_mode: "duty" | "mention_only" | "muted"
  joined_at: string
  removed_at: string | null
  working: boolean
}

export interface ChatRoomMessageAuthor {
  member_id: string
  kind: "user" | "agent"
  display_name: string
  avatar_url: string
  icon: string
  owner_user_id: string
  removed: boolean
}

export interface ChatRoomMention {
  kind: "user" | "agent"
  member_id: string
  display_name: string
  removed: boolean
}

export interface ChatRoomMessage {
  id: string
  room_id: string
  seq: number
  author: ChatRoomMessageAuthor
  text: string
  mentions: ChatRoomMention[]
  attachments: Array<{ name: string; size: number }>
  in_reply_to_seq: number | null
  created_at: string
}

export interface RoomStage {
  file_name: string
  holder_member_id: string
  since: string
}

export interface ChatRoomDetail extends ChatRoom {
  members: ChatRoomMember[]
  stage: RoomStage | null
  agent_turn_limit: number
  agent_messages_since_human: number | null
  agent_paused: boolean
}

export function updateRoom(
  roomId: string,
  patch: { name?: string; agent_turn_limit?: number },
): Promise<ChatRoomDetail> {
  return apiFetch<ChatRoomDetail>(`/api/rooms/${encodeURIComponent(roomId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  })
}

export function showOnStage(
  roomId: string,
  fileName: string,
): Promise<{ stage: RoomStage | null }> {
  return apiFetch<{ stage: RoomStage | null }>(
    `/api/rooms/${encodeURIComponent(roomId)}/stage`,
    { method: "POST", body: JSON.stringify({ file_name: fileName }) },
  )
}

export interface ChatRoomMessagePage {
  items: ChatRoomMessage[]
  latest_seq: number
}

export function listRooms(): Promise<{ items: ChatRoom[] }> {
  return apiFetch<{ items: ChatRoom[] }>("/api/rooms")
}

export function createRoom(name: string): Promise<ChatRoom> {
  return apiFetch<ChatRoom>("/api/rooms", {
    method: "POST",
    body: JSON.stringify({ name }),
  })
}

export function getRoom(roomId: string): Promise<ChatRoomDetail> {
  return apiFetch<ChatRoomDetail>(`/api/rooms/${encodeURIComponent(roomId)}`)
}

export function deleteRoom(roomId: string): Promise<{ deleted: boolean }> {
  return apiFetch<{ deleted: boolean }>(`/api/rooms/${encodeURIComponent(roomId)}`, {
    method: "DELETE",
  })
}

export function listMembers(roomId: string): Promise<{ items: ChatRoomMember[] }> {
  return apiFetch<{ items: ChatRoomMember[] }>(
    `/api/rooms/${encodeURIComponent(roomId)}/members`,
  )
}

export function addUserMember(roomId: string, userId: string): Promise<ChatRoomMember> {
  return apiFetch<ChatRoomMember>(
    `/api/rooms/${encodeURIComponent(roomId)}/members/users`,
    { method: "POST", body: JSON.stringify({ user_id: userId }) },
  )
}

export function removeMember(
  roomId: string,
  memberId: string,
): Promise<{ removed: boolean }> {
  return apiFetch<{ removed: boolean }>(
    `/api/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(memberId)}`,
    { method: "DELETE" },
  )
}

export function listMessages(
  roomId: string,
  params: { after?: number; before?: number; limit?: number } = {},
): Promise<ChatRoomMessagePage> {
  const query = new URLSearchParams()
  if (params.after !== undefined) query.set("after", String(params.after))
  if (params.before !== undefined) query.set("before", String(params.before))
  if (params.limit !== undefined) query.set("limit", String(params.limit))
  const suffix = query.size > 0 ? `?${query.toString()}` : ""
  return apiFetch<ChatRoomMessagePage>(
    `/api/rooms/${encodeURIComponent(roomId)}/messages${suffix}`,
  )
}

export function sendMessage(
  roomId: string,
  payload: {
    text: string
    mentions?: Array<{ kind: "user" | "agent"; member_id: string }>
    in_reply_to_seq?: number | null
  },
): Promise<ChatRoomMessage> {
  return apiFetch<ChatRoomMessage>(
    `/api/rooms/${encodeURIComponent(roomId)}/messages`,
    { method: "POST", body: JSON.stringify(payload) },
  )
}

export function mergeMessages(
  existing: readonly ChatRoomMessage[],
  incoming: readonly ChatRoomMessage[],
): ChatRoomMessage[] {
  if (incoming.length === 0) return existing as ChatRoomMessage[]
  const bySeq = new Map<number, ChatRoomMessage>()
  for (const message of existing) bySeq.set(message.seq, message)
  for (const message of incoming) bySeq.set(message.seq, message)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

export function latestSeq(messages: readonly ChatRoomMessage[]): number {
  return messages.length === 0 ? 0 : messages[messages.length - 1].seq
}

export interface ChatRoomAgentCandidate {
  agent_ref: string
  name: string
  icon: string
}

export function listAgentCandidates(
  roomId: string,
): Promise<{ items: ChatRoomAgentCandidate[] }> {
  return apiFetch<{ items: ChatRoomAgentCandidate[] }>(
    `/api/rooms/${encodeURIComponent(roomId)}/candidates/agents`,
  )
}

export function addAgentMember(
  roomId: string,
  agentRef: string,
  nickname = "",
): Promise<ChatRoomMember> {
  return apiFetch<ChatRoomMember>(
    `/api/rooms/${encodeURIComponent(roomId)}/members/agents`,
    { method: "POST", body: JSON.stringify({ agent_ref: agentRef, nickname }) },
  )
}

export interface ChatRoomFile {
  name: string
  size: number
  updated_at: string
}

export function listRoomFiles(roomId: string): Promise<{ items: ChatRoomFile[] }> {
  return apiFetch<{ items: ChatRoomFile[] }>(
    `/api/rooms/${encodeURIComponent(roomId)}/files`,
  )
}

export function roomFileUrl(roomId: string, name: string): string {
  return `/api/rooms/${encodeURIComponent(roomId)}/files/${encodeURIComponent(name)}`
}

export async function uploadRoomFile(
  roomId: string,
  file: File,
): Promise<{ file: ChatRoomFile; message: ChatRoomMessage }> {
  const form = new FormData()
  form.append("file", file)
  return apiFetch<{ file: ChatRoomFile; message: ChatRoomMessage }>(
    `/api/rooms/${encodeURIComponent(roomId)}/files`,
    { method: "POST", body: form },
  )
}

export function deleteRoomFile(
  roomId: string,
  name: string,
): Promise<{ deleted: boolean }> {
  return apiFetch<{ deleted: boolean }>(
    `/api/rooms/${encodeURIComponent(roomId)}/files/${encodeURIComponent(name)}`,
    { method: "DELETE" },
  )
}


export function renameMember(
  roomId: string,
  memberId: string,
  displayName: string,
): Promise<ChatRoomMember> {
  return apiFetch<ChatRoomMember>(
    `/api/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(memberId)}`,
    { method: "PATCH", body: JSON.stringify({ display_name: displayName }) },
  )
}
