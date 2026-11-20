import type { PostChatFollowup, TurnProjection } from "./projection"

/** 返回最新根会话轮次的小结；新用户消息到达后旧小结立即失效。 */
export function latestPostChatFollowup(turns: TurnProjection[]): PostChatFollowup | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    if (
      turn.loop_id === "root" &&
      (turn.role === "user" || turn.role === "assistant") &&
      (turn.kind ?? "message") === "message" &&
      !turn.blocks.some((block) =>
        ["mode_change", "plan_status", "plan_update", "ask_user_answer"].includes(block.type),
      )
    ) {
      return turn.role === "assistant" ? (turn.post_chat_followup ?? null) : null
    }
  }
  return null
}
