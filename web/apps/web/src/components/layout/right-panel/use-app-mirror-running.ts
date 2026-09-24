import { apiFetch } from "@/agent"
import { BladeApiError, PollingBackoff } from "@blade-hq/agent-client/internal"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useRef } from "react"

/** app-mirror-running 探测查询下一次轮询间隔（毫秒），false 表示停止轮询。
 * 抽成纯函数单独导出，方便脱离组件渲染和真实定时器直接做单元测试——组件里
 * 只是把 react-query 的 refetchInterval 回调接进来调用它，逻辑本身见下方
 * 三个分支的注释。 */
const APP_MIRROR_RUNNING_POLL_MS = 3000
const APP_MIRROR_RUNNING_POLL_GRACE_TICKS = 5
function isAppMirrorRecoveryError(error: unknown): boolean {
  return (
    error instanceof BladeApiError &&
    error.response.headers.get("X-Blade-Appmirrord-Recovery") === "in-progress"
  )
}

export function appMirrorRunningGraceBaseline(
  state: { dataUpdateCount: number; error?: unknown; errorUpdateCount?: number },
  currentBaseline: number,
): number {
  // 恢复期间的失败不属于“恢复完成后等目标出现”的普通宽限窗口。每次收到
  // 恢复标记都把累计计数推进到当前值，使随后第一个 running:false 从零开始
  // 计算宽限，而不是被之前的恢复 503 立即耗尽。
  return isAppMirrorRecoveryError(state.error)
    ? state.dataUpdateCount + (state.errorUpdateCount ?? 0)
    : currentBaseline
}

export function appMirrorRunningPollInterval(
  state: {
    data?: boolean
    dataUpdateCount: number
    error?: unknown
    errorUpdateCount?: number
  },
  isStreaming: boolean,
  graceBaseline: number,
): number | false {
  if (state.data === true) return false // 已经确认在跑，不需要再查
  // Server 正在修复 appmirrord 身份时，恢复耗时可能超过普通的五次宽限。
  // 这个显式响应头只表示可恢复的临时状态；继续轮询仍会经过下方
  // PollingBackoff，避免恢复期间形成高频请求。普通 503 仍按宽限次数停手。
  if (isAppMirrorRecoveryError(state.error)) {
    return APP_MIRROR_RUNNING_POLL_MS
  }
  // agent 还在流式输出时紧跟着查（它随时可能触发 launch）；流式一结束再宽限
  // 几次（覆盖"消息刚说完，appmirrord 状态还没来得及同步"的短窗口），之后
  // 停手——不用为一个已经说完话、且从没显示过要用这个能力的静态会话无限占用
  // 资源轮询。
  //
  // 宽限次数必须从 graceBaseline（streaming 结束那一刻的 dataUpdateCount）往
  // 后数，不能直接用 dataUpdateCount 本身——dataUpdateCount 是这个 query 整个
  // 生命周期的累计值，一轮跑得比较久的 streaming（agent 好几步之后才触发
  // launch）光是流式期间就已经轮询超过宽限次数，streaming 一结束宽限当场
  // "已经用完"，直接停轮询；这时如果 launch 恰好在这条 turn 快结束时才真正
  // 成功，探测器永远追不上，标签页要等用户手动刷新页面才会出现（Codex review
  // 指出，历史加载会立刻查到 running:true，跟实时视图不一致，违反"流式与
  // 历史必须产生相同结果"这条约束）。
  const ticksSinceStreamingEnded = state.dataUpdateCount + (state.errorUpdateCount ?? 0) - graceBaseline
  return isStreaming || ticksSinceStreamingEnded < APP_MIRROR_RUNNING_POLL_GRACE_TICKS
    ? APP_MIRROR_RUNNING_POLL_MS
    : false
}

/**
 * 「电脑镜像」是否真有目标在跑（/app-mirror/health 的 running 字段），带流式宽限与
 * 失败退避的轮询。从 RightPanel 原样搬出，返回当前探测结果。
 */
export function useAppMirrorRunning(
  activeSessionId: string | null | undefined,
  isStreaming: boolean,
): boolean {
  // streaming 结束那一刻的 dataUpdateCount 快照，宽限次数从这里往后数（见
  // appMirrorRunningPollInterval 顶部注释）；用 ref 而不是 state，因为它只是
  // 给 refetchInterval 回调读的内部记账值，变化不需要触发重新渲染。
  //
  // 这个 ref 是整个组件实例共用的一份，不会随 activeSessionId 变化自动清零
  // （query 本身换了新的 queryKey、dataUpdateCount 从 0 重新计数，但这个 ref
  // 不属于 query 状态，不会跟着重置）——如果不主动清，切换会话（Codex review
  // 指出）会把上一个会话残留的基线（比如上一个会话跑了很久的 streaming，
  // 基线是 100）原样带到新会话：新会话刚打开、自己的 dataUpdateCount 从 0
  // 起算，ticksSinceStreamingEnded = 0 - 100 = -100，远小于宽限阈值 5，新
  // 会话（哪怕完全静止、从没提过要用镜像能力）也会一直轮询到自己的
  // dataUpdateCount 涨到 105 才停，平白多打几分钟健康检查请求。切会话时清零。
  const appMirrorRunningGraceBaselineRef = useRef(0)
  useEffect(() => {
    appMirrorRunningGraceBaselineRef.current = 0
  }, [activeSessionId])
  // biome-ignore lint/correctness/useExhaustiveDependencies: 每个会话有独立的退避状态。
  const appMirrorBackoff = useMemo(() => new PollingBackoff(APP_MIRROR_RUNNING_POLL_MS), [activeSessionId])
  const appMirrorRunningRefetchInterval = useCallback(
    (query: {
      state: {
        data?: boolean
        dataUpdateCount: number
        error?: unknown
        errorUpdateCount?: number
      }
    }): number | false => {
      appMirrorRunningGraceBaselineRef.current = appMirrorRunningGraceBaseline(
        query.state,
        appMirrorRunningGraceBaselineRef.current,
      )
      const interval = appMirrorRunningPollInterval(
        query.state,
        isStreaming,
        appMirrorRunningGraceBaselineRef.current,
      )
      const wait = appMirrorBackoff.waitMs()
      return interval === false || wait === false ? false : Math.max(interval, wait)
    },
    [isStreaming, appMirrorBackoff],
  )

  // 「电脑镜像」是否真有目标在跑：探测 /app-mirror/health 的 running 字段。
  // agent 触发 computer launch 不止「直接在 bash 里敲命令」一种路径——Solution
  // 工具函数也可能内部 subprocess 调用它，下面 agentUsedComputerMirror 的历史
  // 消息扫描识别不了这种间接调用（也不该为了识别它去硬编码某个 Solution 的
  // 工具函数名，那是探测器不该管的具体业务）。用运行时状态兜底，跟历史消息
  // 扫描取或，不依赖猜 agent 具体怎么调用的。
  //
  // 必须轮询，查一次不够：agent 可能要跑好几步才会真正调用 launch，用户打开
  // 页面/切会话那一刻查到的 false 不代表"以后也不会变成 true"，react-query
  // 默认不会自己重新拉取，只查一次会让这次探测永远停在过时的结果上（真实复现
  // 过：agent 跑了 15 步才启动 Warlock，首次探测早就查完了，标签一直没出现）。
  // 轮询策略见 appMirrorRunningPollInterval。
  const appMirrorRunningQueryKey = useMemo(
    () => ["app-mirror-running", activeSessionId] as const,
    [activeSessionId],
  )
  const queryClient = useQueryClient()
  const { data: appMirrorRunning = false, refetch: refetchAppMirrorRunning } = useQuery({
    queryKey: appMirrorRunningQueryKey,
    queryFn: async ({ signal }) => {
      try {
        const resp = await apiFetch<{ data?: { running?: boolean } }>(
          `/api/sessions/${activeSessionId}/app-mirror/health`,
          { method: "GET", signal },
        )
        appMirrorBackoff.reset()
        return resp.data?.running === true
      } catch (error) {
        if (!signal.aborted) appMirrorBackoff.failed(error)
        throw error
      }
    },
    enabled: Boolean(activeSessionId),
    staleTime: 0,
    retry: false,
    // A new panel policy may retry an exhausted cached probe once. Existing
    // policies still honor Retry-After and terminal failures.
    retryOnMount: appMirrorBackoff.waitMs() === 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: appMirrorRunningRefetchInterval,
    // 用户很自然地会在 agent 跑多步操作时切去做别的事——react-query 默认只在
    // 浏览器标签页处于前台时才触发 refetchInterval，切走的这段时间轮询会被
    // 暂停，切回来也不会自动补上，只有刷新页面（组件重新挂载）才会重新查。
    refetchIntervalInBackground: true,
  })
  // 轮询一旦因为长时间空闲用完宽限次数而停止（见 appMirrorRunningPollInterval），
  // 之后就算 agent 真的开始新一轮操作（isStreaming 重新变 true），也不会自动
  // 恢复——没有任何机制会去"重新唤醒"一个已经停掉的轮询循环，dataUpdateCount
  // 是整个 query 生命周期的累计值，不会因为 isStreaming 变化而重置。这里显式
  // 监听 isStreaming 由 false 翻到 true 的边沿，主动 refetch 一次唤醒它；唤醒
  // 之后 refetchInterval 会因为 isStreaming=true 继续正常轮询下去。
  //
  // 反过来，isStreaming 由 true 翻到 false 这个边沿同样要处理：一轮跑得比较
  // 久的 streaming（agent 好几步之后才触发 launch）本身在流式期间就已经轮询
  // 超过宽限次数，streaming 一结束、宽限计数照旧从 0 起会立刻判定"早就用完"
  // 直接停轮询——所以这里把宽限基线重置为这一刻的 dataUpdateCount，宽限次数
  // 改成从这个新基线往后数；同时主动 refetch 一次，缩小"launch 恰好在这条
  // turn 快结束时才真正成功"这种情况下的追赶窗口。
  const wasStreamingRef = useRef(isStreaming)
  useEffect(() => {
    if (isStreaming && !wasStreamingRef.current) {
      if (appMirrorBackoff.waitMs() === 0) refetchAppMirrorRunning()
    } else if (!isStreaming && wasStreamingRef.current) {
      const state = queryClient.getQueryState(appMirrorRunningQueryKey)
      appMirrorRunningGraceBaselineRef.current =
        (state?.dataUpdateCount ?? 0) + (state?.errorUpdateCount ?? 0)
      if (appMirrorBackoff.waitMs() === 0) refetchAppMirrorRunning()
    }
    wasStreamingRef.current = isStreaming
  }, [isStreaming, refetchAppMirrorRunning, queryClient, appMirrorRunningQueryKey, appMirrorBackoff])

  return appMirrorRunning
}
