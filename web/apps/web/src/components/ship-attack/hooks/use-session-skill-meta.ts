import {
  type PrimarySkillSnapshot,
  sessionsApi,
  useSessionStore,
} from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"

/**
 * v2：ship-attack 页面骨架的唯一数据源是 session 主 skill 快照
 * （SessionDetail.primary_skill_snapshot）。
 *
 * 未支持场景（banner 友好提示，不是红色错误）：
 * - `no_primary`：session.primary_skill_id 为空，需要用户从 skill 入口重新
 *   创建带绑定的新 session
 * - `snapshot_missing`：有 primary_skill_id 但快照文件缺失（创建时写失败
 *   或 session 目录被外部清理），此时 skill 元数据不可用
 *
 * 对比 v1：不再通过 `/api/sessions/:id/skills` 的返回长度做推断 + 门控。
 */
export type UnsupportedReason =
  | { kind: "no_primary"; message: string }
  | { kind: "snapshot_missing"; skillId: string; message: string }

export interface SessionSkillMeta {
  snapshot: PrimarySkillSnapshot | undefined
  unsupported: UnsupportedReason | null
  isLoading: boolean
}

export function useSessionSkillMeta(): SessionSkillMeta {
  const sessionId = useSessionStore((s) => s.activeSessionId)

  const sessionDetailQuery = useQuery({
    queryKey: ["session-detail", sessionId],
    queryFn: ({ signal }) => sessionsApi.getSession(sessionId!, { signal }),
    enabled: !!sessionId,
  })

  const detail = sessionDetailQuery.data
  // 明确 null/undefined 区分：undefined 表示还在加载；null/空字符串表示"没绑定"
  const primaryId: string | null | undefined = detail?.primary_skill_id ?? undefined
  const snapshot: PrimarySkillSnapshot | undefined =
    detail?.primary_skill_snapshot ?? undefined

  const unsupported: UnsupportedReason | null = (() => {
    if (detail == null) return null
    if (!primaryId) {
      return {
        kind: "no_primary",
        message:
          "本会话未绑定作战流程 skill。请从 skill 入口新建会话进入 ship-attack。",
      }
    }
    if (!snapshot) {
      return {
        kind: "snapshot_missing",
        skillId: primaryId,
        message: `本会话的 skill 配置（${primaryId}）未初始化完成。请重新创建会话。`,
      }
    }
    return null
  })()

  return {
    snapshot,
    unsupported,
    isLoading: sessionDetailQuery.isLoading,
  }
}
