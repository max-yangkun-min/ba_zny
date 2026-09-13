/**
 * 协同空间成员的管理权限与名字显示。
 *
 * 判定放这里而不是散在组件里：改名和移除是同一条规则，各写一份迟早会出现
 * "按钮显示了但点下去 403"这种前后端对不上的情况。
 */
import type { ChatRoomMember } from "./chat-rooms-api"

/**
 * 能不能改名 / 移除这个成员。
 *
 * 一条规则覆盖两种成员：**房主，或这个成员的归属者**。人的归属者就是他自己，
 * 智能体的归属者是把它拉进来的人（它跑在谁的沙盒里、账单算谁的）。
 *
 * 和服务端 `_can_manage_member` 是同一条判定，改一处要改两处。
 */
export function canManageMember(
  member: Pick<ChatRoomMember, "owner_user_id">,
  currentUserId: string | undefined,
  roomCreatedBy: string,
): boolean {
  if (!currentUserId) return false
  return currentUserId === member.owner_user_id || currentUserId === roomCreatedBy
}

/**
 * 房主的成员行不能被移除——他走了这个协同空间就没人能删了（删除是房主独有的）。
 * 要清理就直接删掉整个空间。
 */
export function canRemoveMember(
  member: Pick<ChatRoomMember, "owner_user_id" | "kind">,
  currentUserId: string | undefined,
  roomCreatedBy: string,
): boolean {
  if (member.kind === "user" && member.owner_user_id === roomCreatedBy) return false
  return canManageMember(member, currentUserId, roomCreatedBy)
}

/**
 * 成员栏里那行副标题：本来叫什么、算谁的。
 *
 * **原名始终显示**，哪怕和群内名一样。看名单的人不该去猜"没写原名"是"没改过"
 * 还是"这一行漏渲染了"——恒定显示，一眼就知道当前看到的是谁。
 */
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
