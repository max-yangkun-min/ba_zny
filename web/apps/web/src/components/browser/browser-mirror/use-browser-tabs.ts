import {
  BROWSER_POLL_FAIL_LIMIT,
  isBrowserDormantError,
  isBrowserUnavailableError,
  nextBrowserPollDelayMs,
} from "@/components/browser/browser-probe"
import { type RefObject, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { type TabInfo, browserApi } from "./browser-api"
import { BROWSER_TAKEOVER_TAB_SWITCH_MESSAGE, mergeTabs } from "./browser-mirror-utils"
import type { BrowserHealth } from "./use-browser-health"

export function useBrowserTabs({
  sessionId,
  health,
  followPausedRef,
}: {
  sessionId: string
  health: BrowserHealth
  followPausedRef: RefObject<boolean>
}) {
  const {
    connected,
    browserDormant,
    browserDormantRef,
    pollStopped,
    pollStoppedRef,
    pollFailuresRef,
    markBrowserDormant,
    markBrowserUnavailable,
    reconnectBrowser,
  } = health
  const [tabs, setTabs] = useState<TabInfo[]>([])
  const tabsRef = useRef<TabInfo[]>([])
  const [target, setTarget] = useState("")
  useEffect(() => {
    tabsRef.current = tabs
  }, [tabs])

  const targetMruRef = useRef<string[]>([])
  useEffect(() => {
    if (!target) return
    targetMruRef.current = [target, ...targetMruRef.current.filter((t) => t !== target)].slice(0, 32)
  }, [target])
  const pickFallbackTarget = (list: TabInfo[], exclude?: string): string => {
    const ids = new Set(list.map((t) => t.id))
    for (const t of targetMruRef.current) {
      if (t !== exclude && ids.has(t)) return t
    }
    return list.find((t) => t.id !== exclude)?.id || ""
  }

  const loadTabs = async (): Promise<boolean> => {
    try {
      const r = await browserApi<TabInfo[]>(sessionId, "GET", "/tabs")
      const list = r?.data || []
      setTabs((prev) => mergeTabs(prev, list))
      setTarget((t) => (list.some((x) => x.id === t) ? t : pickFallbackTarget(list)))
      pollFailuresRef.current = 0
      return true
    } catch (error) {
      if (isBrowserDormantError(error)) {
        markBrowserDormant()
        return false
      }
      if (isBrowserUnavailableError(error)) {
        pollFailuresRef.current += 1
        if (pollFailuresRef.current >= BROWSER_POLL_FAIL_LIMIT) {
          markBrowserUnavailable((error as Error).message || "浏览器暂时连不上")
        }
        return false
      }
      return false
    }
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅按 sessionId 重建轮询；loadTabs 闭包读最新 state
  useEffect(() => {
    if (browserDormant || pollStopped) return
    let cancelled = false
    let timer = 0 as ReturnType<typeof setTimeout> | 0
    const tick = async () => {
      const ok = await loadTabs()
      if (cancelled || pollStoppedRef.current || browserDormantRef.current) return
      const delay = nextBrowserPollDelayMs(ok ? 0 : pollFailuresRef.current)
      if (delay == null) return
      timer = setTimeout(() => {
        void tick()
      }, delay)
    }
    void tick()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [sessionId, browserDormant, pollStopped])

  const newTab = async () => {
    // 跟 act()/closeTab() 同理：新建标签也是主动操作浏览器，Agent 模式下不能放行。
    if (!followPausedRef.current) {
      toast.info("当前浏览器由 agent 操作，请先点\"接管\"再操作浏览器")
      return
    }
    try {
      const known = new Set(tabs.map((t) => t.id))
      await browserApi(sessionId, "POST", "/tabs", { url: "about:blank" })
      const r = await browserApi<TabInfo[]>(sessionId, "GET", "/tabs")
      const list = r?.data || []
      setTabs((prev) => mergeTabs(prev, list))
      const fresh = list.find((t) => !known.has(t.id))
      setTarget(fresh?.id || list[list.length - 1]?.id || "")
    } catch (e) {
      toast.error((e as Error).message)
    }
  }

  const closeTab = async (id: string) => {
    if (!followPausedRef.current) {
      toast.info("当前浏览器由 agent 操作，请先点\"接管\"再关闭标签页")
      return
    }
    if (id === target) setTarget(pickFallbackTarget(tabs, id))
    try {
      await browserApi(sessionId, "DELETE", `/tabs/${id}`)
      await loadTabs()
    } catch (e) {
      toast.error((e as Error).message)
    }
  }

  const switchTab = (id: string) => {
    // 点的就是当前已选中的标签时，setTarget(id) 是 no-op（React 状态没变化，
    // 建连接的 effect 不会重跑）。这个标签如果恰好在 8 次退避重连耗尽后停在
    // 断开状态（比如 browserd 重启期间没连上），用户点它会看起来毫无反应，
    // 只有点别的标签（target 真的变了）才会重新触发连接——误导成"这个标签
    // 死了，只有新建才行"。同一个标签重复点即视作"手动重连"请求，走跟顶部
    // 「重连」按钮一样的路径，重置退避计数、强制重新建连接。
    if (id === target) {
      if (!connected) reconnectBrowser()
    } else {
      setTarget(id)
    }
    void browserApi(sessionId, "POST", `/tabs/${id}/activate`).catch((error: unknown) => {
      toast.error("切换标签页失败", { description: error instanceof Error ? error.message : undefined })
    })
  }

  // 用户手动点标签条切标签：跟 act()/newTab()/closeTab() 同一条规则——没接管，
  // 浏览器相关的任何操作都不许做，切标签也不例外（产品明确要求过，不是遗漏）。
  // 手动模式下才真的切（switchTab 会带 /activate，让 Chrome 全局前置标签真的
  // 切过去，此时是人在真接管、有意切过去操作，跟录制画面跟的全局前置状态不冲突）。
  const onUserTabClick = (id: string) => {
    if (followPausedRef.current) {
      switchTab(id)
    } else {
      toast.info(BROWSER_TAKEOVER_TAB_SWITCH_MESSAGE)
    }
  }

  const followNewTab = async () => {
    const known = new Set(tabsRef.current.map((t) => t.id))
    for (let i = 0; i < 8; i++) {
      try {
        const r = await browserApi<TabInfo[]>(sessionId, "GET", "/tabs")
        const list = r?.data || []
        const fresh = list.find((t) => !known.has(t.id))
        if (fresh) {
          setTabs((prev) => mergeTabs(prev, list))
          switchTab(fresh.id)
          return
        }
        setTabs((prev) => mergeTabs(prev, list))
      } catch {
      }
      await new Promise((res) => setTimeout(res, 200))
    }
  }

  return { tabs, setTabs, target, setTarget, newTab, closeTab, onUserTabClick, followNewTab }
}
