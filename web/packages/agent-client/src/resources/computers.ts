import type { BladeClient } from "../blade-client"

/** 一台远程电脑在某个会话眼里的样子。 */
export interface SessionComputer {
  id: string
  label: string
  hostname?: string | null
  os?: string | null
  arch?: string | null
  /** 那台机器的用户主目录，命令默认在这里执行。 */
  home?: string | null
  /** daemon 启动时所在的目录。 */
  workspace?: string | null
  blade_home?: string | null
  allowed_paths?: string[]
  agent_runtimes?: unknown[]
  daemon_version?: string | null
  created_at: string
  last_seen_at?: string | null
  /** 这台电脑此刻连着后端。由服务端读心跳时间判定，不做实时探测。 */
  online: boolean
  /** 这次会话已经启动了它。和 `online` 互相独立。 */
  enabled: boolean
  /** 这次会话本身就跑在这台电脑上。 */
  is_primary: boolean
}

export interface SessionComputerList {
  computers: SessionComputer[]
}

/**
 * 一台电脑在界面上该显示成什么状态。
 *
 * - `primary` 会话自己就住在这台机器上，恒为可用且不能停用
 * - `enabled` 本次会话已启动
 * - `offline` 没启动且当前离线
 * - `idle` 没启动，在线
 *
 * 判定只写这一份，界面只管样式和排版——两边各写一份必然会分叉，
 * 然后其中一边的兜底会把另一边的错误盖住。
 */
export type ComputerState = "primary" | "enabled" | "offline" | "idle"

export function computerState(computer: SessionComputer): ComputerState {
  if (computer.is_primary) return "primary"
  if (computer.enabled) return "enabled"
  return computer.online ? "idle" : "offline"
}

/** 这台电脑的勾选框能不能动。主运行时不能停用——那是会话自己的工作目录所在。 */
export function canToggleComputer(computer: SessionComputer): boolean {
  return !computer.is_primary
}

/**
 * 列表顺序：可用的在前，其次在线的，最后按名字。
 * 让人一眼先看到手边有什么，而不是从一堆离线机器里找。
 */
export function sortComputers(computers: SessionComputer[]): SessionComputer[] {
  return [...computers].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
    if (a.online !== b.online) return a.online ? -1 : 1
    return a.label.localeCompare(b.label)
  })
}

/** 会话可以操作哪些远程电脑。 */
export class ComputersResource {
  constructor(private client: BladeClient) {}

  /**
   * 列出当前用户的全部电脑，带上"在不在线"和"这次会话能不能用"。
   * 服务端只查库，电脑离线时同样返回，所以拿得到"它离线了"这个结论。
   */
  list(sessionId: string): Promise<SessionComputerList> {
    return this.client.json(
      "GET",
      `/api/sessions/${encodeURIComponent(sessionId)}/computers`,
    )
  }

  /**
   * 启动或停止一台电脑。只改这次会话的可用范围，不会碰远程机器，
   * 电脑离线时同样能登记，等它上线就直接可用。
   */
  setEnabled(
    sessionId: string,
    computer: string,
    enabled: boolean,
  ): Promise<SessionComputer> {
    return this.client.json(
      "PUT",
      `/api/sessions/${encodeURIComponent(sessionId)}/computers/${encodeURIComponent(computer)}/enabled`,
      { enabled },
    )
  }
}
