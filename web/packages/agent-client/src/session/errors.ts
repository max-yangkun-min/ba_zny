import { isRecord } from "../shared/type-guards"

/**
 * 一次会话操作的失败。
 *
 * `code` 是服务端给的机器可读原因（如 `owner_timeout` / `route_broken`），
 * 调用方据此决定要不要重试；`message` 是可以直接展示的业务文案，不要当协议解析。
 */
export class AgentSessionError extends Error {
  readonly name = "AgentSessionError"
  readonly code?: string

  constructor(message: string, code?: string) {
    super(message)
    this.code = code
  }
}

export function subscriptionError(response: unknown, sessionId: string): AgentSessionError | undefined {
  if (isRecord(response) && response.ok === true &&
    (!("session_id" in response) || response.session_id === sessionId)) return undefined
  const data = isRecord(response) ? response : {}
  return new AgentSessionError(
    (typeof data.message === "string" && data.message) ||
      (typeof data.error === "string" && data.error) || "Session subscription failed",
    typeof data.code === "string" ? data.code : "subscription_failed",
  )
}
