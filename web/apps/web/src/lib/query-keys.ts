/**
 * React Query 的 queryKey 工厂：同一个接口只有一个 key。
 *
 * 同一份数据落在两个 key 下，失效只会命中其中一个——另一处界面静默显示旧数据，不报错。
 * 所以 key 一律从这里取，不在调用点手写数组：
 *
 * - 按领域分层，根名统一（`sessions`、`agent-board`……），整个领域可以按根失效；
 * - ID 一律转成字符串：路由参数是字符串、接口返回是数字，混用就会裂成两个 key。
 *
 * 新领域、新接口在各自领域迁移时补进来；没迁移的调用点暂时仍手写，但必须与这里的形状一致。
 */

/** 查询被 `enabled: false` 挡住时调用方可能还没有 ID，空值原样留在 key 里（不会发请求）。 */
type Id = string | number | null | undefined

const id = (value: Id) => (value == null ? value : String(value))

export const queryKeys = {
  sessions: {
    all: ["sessions"] as const,
    /** `GET /api/sessions/:id/skill-info` */
    skillInfo: (sessionId: Id) => ["sessions", id(sessionId), "skill-info"] as const,
  },
  agentBoard: {
    all: ["agent-board"] as const,
    /** `GET /api/agent-board/projects/:id/board-tasks`，缓存里是接口原样返回的数组。 */
    boardTasks: (projectId: Id) => ["agent-board", "board-tasks", id(projectId)] as const,
    /** `GET /api/agent-board/projects/:id/sessions`，缓存里是接口原样返回的数组。 */
    projectSessions: (projectId: Id) => ["agent-board", "sessions", id(projectId)] as const,
  },
}

/**
 * 缓存默认值：`main.tsx` 的 QueryClient 默认 `staleTime` 30 秒。
 *
 * 由 socket 事件维护新鲜度的查询不靠这个默认值，在查询上显式展开 `SOCKET_MAINTAINED`：
 * 数据变化靠事件触发失效，挂载时不因“过期”再拉一次。只有事件确实覆盖了这份数据的全部
 * 变化来源时才能用——漏掉的来源会让界面一直停在旧数据上。
 */
export const SOCKET_MAINTAINED = { staleTime: Number.POSITIVE_INFINITY } as const
