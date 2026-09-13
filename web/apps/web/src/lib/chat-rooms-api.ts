/**
 * 协同房间的 REST client。
 *
 * 一律走 `apiFetch`（`BladeClient` 的薄封装，带 bearer token）。原生 `fetch` 只靠
 * 浏览器 cookie，token 用户和 cookie 用户不一致时后端会按错误的 user_id 处理。
 *
 * 服务端说明见 docs/specs/260901-chat-rooms/design.md。
 */
import { apiFetch } from "@/agent"

export interface ChatRoom {
  id: string
  name: string
  created_by: string
  created_at: string
  updated_at: string
}

/** 成员对客户端的形状。**没有 session_id**——房间只记录谁说了什么。 */
export interface ChatRoomMember {
  id: string
  kind: "user" | "agent"
  /** 协同空间里大家怎么称呼它。可改，对话里显示的就是这个。 */
  display_name: string
  /** 它本来叫什么：智能体是来源名，人是账号上的当前名字。 */
  source_name: string
  /** 头像图片地址。**只会是 URL**；智能体的预设图标名在 `icon`。 */
  avatar_url: string
  /** 智能体的预设图标名（sparkles / briefcase…）。人类成员为空。 */
  icon: string
  /** 人是他自己；智能体是拉它进来的人（它的账单算谁的）。 */
  owner_user_id: string
  /** 归属者的展示名。界面显示这个，不显示 id。 */
  owner_display_name: string
  delivery_mode: "duty" | "mention_only" | "muted"
  joined_at: string
  removed_at: string | null
  /** 这会儿在不在干活。只是状态，不暴露它的会话——协同空间只记录发言。 */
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
  /** 已退出房间：保留提及记录，但渲染成不可点击。 */
  removed: boolean
}

export interface ChatRoomMessage {
  id: string
  room_id: string
  /** 房间内单调递增，是增量拉取与去重的唯一依据。 */
  seq: number
  author: ChatRoomMessageAuthor
  text: string
  mentions: ChatRoomMention[]
  /** 协同文件引用。文件本身在房间共享存储里，这里只是引用。 */
  attachments: Array<{ name: string; size: number }>
  in_reply_to_seq: number | null
  created_at: string
}

/** 共享大屏当前放着什么。null = 没人在演示，各看各的。 */
export interface RoomStage {
  file_name: string
  holder_member_id: string
  since: string
}

export interface ChatRoomDetail extends ChatRoom {
  members: ChatRoomMember[]
  stage: RoomStage | null
  /** 自上一条人类消息之后允许智能体连续发多少条。到顶停止自动唤醒。 */
  agent_turn_limit: number
  agent_messages_since_human: number | null
  /** 已经到顶了：智能体不会再被自动叫醒，直到有人说句话。 */
  agent_paused: boolean
}

/** 改协同空间的名字 / 智能体连续发言上限。任何成员都能改。 */
export function updateRoom(
  roomId: string,
  patch: { name?: string; agent_turn_limit?: number },
): Promise<ChatRoomDetail> {
  return apiFetch<ChatRoomDetail>(`/api/rooms/${encodeURIComponent(roomId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  })
}

/**
 * 把一个协同文件放上共享大屏，所有人的屏幕跟着变；空文件名 = 下屏。
 *
 * 抢得动，但服务端会在消息流里落一条通知——这就是"打招呼"。
 */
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

/**
 * 拉协同消息。`after` 增量、`before` 向前翻页。
 *
 * 断线重连、订阅之前的空档，都靠 `after=<自己见过的最大 seq>` 补齐——和智能体
 * 成员走的是同一条路径，前端不需要另一套补偿机制。
 */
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

/**
 * 按 seq 合并新消息，返回升序去重的结果。
 *
 * 实时广播和增量拉取会重叠——广播到的那条，补拉时多半也会再拿到一次。平台只保证
 * seq 稳定，去重是消费方自己的事，所以这件事必须有一个地方做对，而不是散在
 * 各个组件里。
 */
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

/** 可以拉进房间的智能体候选。候选范围由服务端定死：只有自己名下的。 */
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
  /** 在这个协同空间里叫什么。留空用它自己的名字。 */
  nickname = "",
): Promise<ChatRoomMember> {
  return apiFetch<ChatRoomMember>(
    `/api/rooms/${encodeURIComponent(roomId)}/members/agents`,
    { method: "POST", body: JSON.stringify({ agent_ref: agentRef, nickname }) },
  )
}

/** 协同文件。文件归群，不归任何人的工作区。 */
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
  // 不设 Content-Type：交给浏览器带上 multipart 的 boundary，手写会漏掉它。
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


/** 改一个成员在本协同空间里的显示名。权限同移除：房主或该成员的归属者。 */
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
