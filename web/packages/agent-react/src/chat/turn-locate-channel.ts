import { useEffect, useState } from "react"

/**
 * 跨组件「定位到某条发言」的请求通道。
 *
 * 消息列表（MessageList）与右侧脉络面板不在同一棵组件树里，而定位到窗口外
 * 的历史发言需要 MessageList 内部的虚拟列表状态（isEntryLoaded / revealEntry /
 * 滚动容器），脉络面板拿不到这些。这里用一个模块级 store 把「点击脉络里的
 * 某条发言」变成一条带序号的信令，MessageList 监听后在它自己的
 * useTurnNavigation.selectEntry 里执行完整定位（跨页加载 + 滚动 + 高亮）。
 *
 * 与 composer-channels 同一模式：module singleton + 订阅回调，
 * 不依赖任何宿主 store，SDK 内可复用。
 */

export interface TurnLocateRequest {
  entryId: string
  /** 单调递增，避免「同一条发言点两次」或「晚到的旧信号」被误判成新请求。 */
  seq: number
}

/** 执行侧回传的进度：面板据此显示「正在定位」/失败提示。 */
export interface TurnLocateStatus {
  seq: number
  entryId: string
  state: "pending" | "failed"
}

let state: Record<string, TurnLocateRequest> = {}
let statusState: Record<string, TurnLocateStatus> = {}
let seqCounter = 0
const listeners = new Set<() => void>()

function setState(update: (current: Record<string, TurnLocateRequest>) => Record<string, TurnLocateRequest>) {
  const next = update(state)
  if (next === state) return
  state = next
  for (const listener of [...listeners]) listener()
}

function setStatus(update: (current: Record<string, TurnLocateStatus>) => Record<string, TurnLocateStatus>) {
  const next = update(statusState)
  if (next === statusState) return
  statusState = next
  for (const listener of [...listeners]) listener()
}

export const turnLocateChannel = {
  getState: () => state,
  getStatus: () => statusState,
  request(sessionId: string, entryId: string) {
    seqCounter += 1
    const seq = seqCounter
    setState((current) => ({ ...current, [sessionId]: { entryId, seq } }))
    setStatus((current) => ({ ...current, [sessionId]: { seq, entryId, state: "pending" } }))
  },
  /** 执行侧回传进度；只有最新一次请求的结果会被接受。 */
  report(sessionId: string, seq: number, state: TurnLocateStatus["state"]) {
    setStatus((current) => {
      const entry = current[sessionId]
      if (!entry || entry.seq !== seq) return current
      return { ...current, [sessionId]: { ...entry, state } }
    })
  },
  /** 定位完成（成功）：清掉进度，面板不再显示「正在定位」。 */
  clearStatus(sessionId: string, seq: number) {
    setStatus((current) => {
      const entry = current[sessionId]
      if (!entry || entry.seq !== seq) return current
      const next = { ...current }
      delete next[sessionId]
      return next
    })
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
  /** 某条信令已被消费：同 seq 不再重复定位（避免重新挂载时又跳一次）。 */
  consume(sessionId: string, seq: number) {
    setState((current) => {
      const request = current[sessionId]
      if (!request || request.seq !== seq) return current
      const next = { ...current }
      delete next[sessionId]
      return next
    })
  },
  /** 只清进度、不动未消费的请求（列表卸载时用）。 */
  clearStatusForSession(sessionId: string) {
    setStatus((current) => {
      if (!(sessionId in current)) return current
      const next = { ...current }
      delete next[sessionId]
      return next
    })
  },
  clearSession(sessionId: string) {
    setState((current) => {
      if (!(sessionId in current)) return current
      const next = { ...current }
      delete next[sessionId]
      return next
    })
  },
  reset() {
    setState(() => ({}))
    setStatus(() => ({}))
  },
}

/**
 * 订阅某个会话的定位请求。
 *
 * 用「命令式订阅 + useState」而不是 useSyncExternalStore：每条信令都是一次
 * **一次性事件**（点一下就执行一次），store 里不留状态，消费完立即清空。
 * useSyncExternalStore 要的是「可重复读取的快照」，在这种事件通道上反而容易
 * 因为快照被清空/重读而漏掉那一次更新。
 */
export function useTurnLocateRequest(sessionId: string | null | undefined): TurnLocateRequest | null {
  const [request, setRequest] = useState<TurnLocateRequest | null>(null)
  useEffect(() => {
    if (!sessionId) {
      setRequest(null)
      return
    }
    // 订阅前可能已经有一条未被消费的请求（面板先点、列表后挂载），先读一次。
    setRequest(turnLocateChannel.getState()[sessionId] ?? null)
    return turnLocateChannel.subscribe(() => {
      setRequest(turnLocateChannel.getState()[sessionId] ?? null)
    })
  }, [sessionId])
  return request
}

/**
 * 订阅某个会话最近一次定位的进度。面板用它显示「正在定位」和失败提示——
 * 定位实际由消息列表执行，面板自己的 useTurnNavigation 拿不到这份状态。
 */
export function useTurnLocateStatus(sessionId: string | null | undefined): TurnLocateStatus | null {
  const [status, setStatus] = useState<TurnLocateStatus | null>(null)
  useEffect(() => {
    if (!sessionId) {
      setStatus(null)
      return
    }
    setStatus(turnLocateChannel.getStatus()[sessionId] ?? null)
    return turnLocateChannel.subscribe(() => {
      setStatus(turnLocateChannel.getStatus()[sessionId] ?? null)
    })
  }, [sessionId])
  return status
}
