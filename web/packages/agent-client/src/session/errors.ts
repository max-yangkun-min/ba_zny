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
