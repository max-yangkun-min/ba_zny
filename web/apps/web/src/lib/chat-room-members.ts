import type { ChatRoomMember } from "./chat-rooms-api"

export function canManageMember(
  member: Pick<ChatRoomMember, "owner_user_id">,
  currentUserId: string | undefined,
  roomCreatedBy: string,
): boolean {
  if (!currentUserId) return false
  return currentUserId === member.owner_user_id || currentUserId === roomCreatedBy
}

export function canRemoveMember(
  member: Pick<ChatRoomMember, "owner_user_id" | "kind">,
  currentUserId: string | undefined,
  roomCreatedBy: string,
): boolean {
  if (member.kind === "user" && member.owner_user_id === roomCreatedBy) return false
  return canManageMember(member, currentUserId, roomCreatedBy)
}

export function memberSubtitle(
  member: Pick<
    ChatRoomMember,
    "kind" | "display_name" | "source_name" | "owner_display_name"
  >,
): string {
  const source = member.source_name || member.display_name
  if (member.kind === "agent") {
    return `${source} · ${member.owner_display_name} 的`
  }
  return source
}
