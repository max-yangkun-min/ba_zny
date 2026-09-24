import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useLocation, useParams, useSearch } from "wouter"
import { ChatView, sessionsApi, useChatStore, useSessionStore } from "@/agent"
import { useConnectionStore } from "@/agent/stores/connection-store"
import { Chevron } from "@/components/elite-design/studio/components/Chevron"
import { StudioFactorySidebar } from "@/components/elite-design/StudioFactorySidebar"
import { isSpecComplete, loadSpecFromSession } from "@/components/elite-design/studio/data/load-spec"
import {
  createSpecLoader,
  isSpecFileChange,
  type SpecLoader,
} from "@/components/elite-design/studio/data/spec-loader"
import type { ProductSpec } from "@/components/elite-design/studio/spec/schema"
import {
  ControlPanel,
  SPEED_MS,
  SUBTITLE_FS,
  type AppMode,
  type DemoConfig,
  type Tab,
} from "@/components/elite-design/studio/views/ControlPanel"
import { DataFlowView } from "@/components/elite-design/studio/views/DataView"
import { FreeStage } from "@/components/elite-design/studio/views/FreeStage"
import { GuidedStage } from "@/components/elite-design/studio/views/GuidedStage"
import "@/components/elite-design/studio/render/demo.css"
import "@/components/elite-design/studio/studio.css"
import { isEliteDesignSession } from "@/lib/design-sessions"
import { queryKeys } from "@/lib/query-keys"

type EliteDesignSession = Awaited<ReturnType<typeof sessionsApi.listSessions>>[number]

// 单轮 spec 加载上限：超过就中止本轮、按瞬时失败处理，避免某个挂起的请求卡住后续加载。
// 取值宽到健康网络下正常加载（约 1~2s）绝不会触发，又能兜住真挂起。
const SPEC_LOAD_TIMEOUT_MS = 20_000
// 还没拿到过完整 spec 时的重试间隔（首次加载瞬时失败、有屏幕或资源没拉到、或智能体还没写出 spec）。已完成的历史会话
// 之后可能再无文件事件，靠这几次兜底；用完即停，后续只靠文件变更事件。
const SPEC_INITIAL_RETRY_DELAYS_MS = [3_000, 10_000, 30_000]
// 智能体一次写多个原型文件会连发多条变更事件，合并成一次加载。
const SPEC_RELOAD_DEBOUNCE_MS = 300

// spec 变化时对齐选择集：保留仍存在的旧选择，全没了则全选。
// 内容不变时返回原引用，避免每次轮询刷新引用把演示打回第 0 步。
function resolveSel(prev: string[], all: string[]): string[] {
  const kept = prev.filter((id) => all.includes(id))
  const next = kept.length ? kept : all
  if (next.length === prev.length && next.every((id, i) => id === prev[i])) return prev
  return next
}

// 从 URL 查询串解析初始播放状态：blade elite-design play-modules / play-story 会带
// mode/tab/play/stories/mods 参数，让面板一打开就自动播放对应内容。
function parseStudioParams(search: string) {
  const p = new URLSearchParams(search)
  const list = (v: string | null) => (v ? v.split(",").filter(Boolean) : [])
  const open = (v: string | null) => v !== "0" && v !== "closed"
  const tab = p.get("tab")
  return {
    appMode: (p.get("mode") === "free" ? "free" : "demo") as AppMode,
    tab: (tab === "story" || tab === "data" ? tab : "module") as Tab,
    play: p.get("play") === "1",
    stories: list(p.get("stories")),
    mods: list(p.get("mods")),
    chatOpen: open(p.get("chat")),
    controlsOpen: open(p.get("controls")),
    progressOpen: open(p.get("progress")),
  }
}

function updateOpenParam(params: URLSearchParams, key: string, open: boolean) {
  if (open) {
    params.delete(key)
  } else {
    params.set(key, "0")
  }
}

function getDesignStatusCopy(
  status: string | undefined,
  isStreaming: boolean,
  hasSpec: boolean,
): { title: string; detail: string; tone: "running" | "waiting" } | null {
  if (status === "failed" || status === "interrupted") {
    return {
      title: status === "failed" ? "原型生成失败" : "原型生成已中断",
      detail: "可以在左侧设计对话里继续补充要求，让智能体重新调整原型。",
      tone: "waiting",
    }
  }
  if (status === "waiting_for_input") {
    return {
      title: "设计智能体等待确认",
      detail: "请在左侧设计对话里回复，确认后会继续更新原型。",
      tone: "waiting",
    }
  }
  if (isStreaming || status === "running" || status === "created") {
    return {
      title: "智能体正在编辑原型",
      detail: hasSpec
        ? "当前原型可先查看，后续改动会自动刷新到页面。"
        : "正在生成可交互原型，完成首版后会自动显示在这里。",
      tone: "running",
    }
  }
  if (!hasSpec && !status) {
    return {
      title: "正在连接设计智能体",
      detail: "正在读取会话状态和原型文件。",
      tone: "running",
    }
  }
  return null
}

// Studio 播放器：读取指定会话工作区的 product-spec/spec.json + screens/*.html，
// 播放会自演示的原型（演示视角 + 自由游览 + 数据视角）。
// blade elite-design show <sid> 生成的 iframe 就指向 /elite-design/<sid>。
export default function EliteDesignStudioPage() {
  const { sessionId, projectId } = useParams<{ sessionId: string; projectId?: string }>()
  const [currentPath, navigate] = useLocation()
  const search = useSearch()
  // 仅取挂载时的初值：面板 iframe 的 src 变化（新播放参数）会换 key 整体重挂，
  // 于是每次 play-* 都是一次全新挂载，重新读参数播放。
  const initial = useMemo(() => parseStudioParams(search), [search])

  const [spec, setSpec] = useState<ProductSpec | null>(null)
  const [appMode, setAppMode] = useState<AppMode>(initial.appMode)
  const [tab, setTab] = useState<Tab>(initial.tab)
  // 从 URL 指定的子集作初值；resolveSel 会在 spec 到达后保留仍存在的选择。
  const [moduleIds, setModuleIds] = useState<string[]>(initial.mods)
  const [cfg, setCfg] = useState<DemoConfig>({
    storyIds: initial.stories,
    showAssumptions: true,
    speed: "normal",
    subtitleSize: "large",
  })
  const [bottomOpen, setBottomOpen] = useState(initial.progressOpen)
  const [rightOpen, setRightOpen] = useState(initial.controlsOpen)
  const [chatOpen, setChatOpen] = useState(initial.chatOpen)
  const autoPlay = initial.play
  const sessionStatus = useSessionStore((s) =>
    sessionId ? s.sessions.find((session) => session.id === sessionId)?.status : undefined,
  )
  const isStreaming = useChatStore((s) =>
    sessionId ? (s.isStreaming[sessionId] ?? false) : false,
  )
  const statusCopy = getDesignStatusCopy(sessionStatus, isStreaming, Boolean(spec))
  const showSessionList = currentPath.startsWith("/sol/elite-design/sess/")
  const queryClient = useQueryClient()
  // 列表只决定「有哪些设计会话」，不轮询：状态、标题、更新时间以会话 store 为准
  // （socket 推送维护），store 里设计会话的增删触发重拉一次列表。
  const eliteSessionsQuery = useQuery({
    queryKey: queryKeys.eliteDesign.sessions,
    queryFn: () => sessionsApi.listSessions(undefined, "elite-design"),
    enabled: showSessionList,
    // 删除会话没有推送事件：切回本页时对一次账，其它标签页 / 设备删掉的会话随之消失。
    refetchOnWindowFocus: true,
  })
  const storeSessions = useSessionStore((s) => s.sessions)
  const eliteSessions = useMemo(() => {
    const listed = eliteSessionsQuery.data ?? []
    const live = new Map(storeSessions.map((session) => [session.id, session]))
    return listed.map((session) => {
      const current = live.get(session.id)
      return current
        ? { ...session, status: current.status, intent: current.intent, updated_at: current.updated_at }
        : session
    })
  }, [eliteSessionsQuery.data, storeSessions])
  // 会话 store 里设计会话的集合变了（别处新建或删除）就重拉一次列表：列表只增不删的话，
  // 在别的标签页 / 设备删掉的会话会一直留在这里点不开。
  const storeEliteIds = useMemo(
    () =>
      storeSessions
        .filter(isEliteDesignSession)
        .map((session) => session.id)
        .sort()
        .join(","),
    [storeSessions],
  )
  const prevStoreEliteIdsRef = useRef(storeEliteIds)
  useEffect(() => {
    if (prevStoreEliteIdsRef.current === storeEliteIds) return
    prevStoreEliteIdsRef.current = storeEliteIds
    void queryClient.invalidateQueries({ queryKey: queryKeys.eliteDesign.sessions })
  }, [queryClient, storeEliteIds])

  // 让这个会话在本 app 实例里“活起来”：注册进会话列表 + 设为活动会话。
  // setActiveSession 会触发三件事——onSessionChange 让 socket 订阅该会话（流式生效）、
  // refreshSessionDetail 拉会话详情、setActiveSession 灌历史，与主聊天页完全一致。
  // 直接打开的既有会话先 registerCreatedSession({ fresh: false }) 补进 sessions 列表，
  // 否则 ChatView 内部 sessions.find 会短暂落空。本页是独立 app 实例（iframe 内），
  // 设活动会话不会影响父/主会话。
  useEffect(() => {
    if (!sessionId) return
    let cancelled = false
    const open = async () => {
      const store = useSessionStore.getState()
      if (store.activeSessionId === sessionId) return
      if (!store.sessions.some((s) => s.id === sessionId)) {
        try {
          const detail = await sessionsApi.getSession(sessionId)
          if (cancelled || !detail) return
          useSessionStore.getState().registerCreatedSession(detail, undefined, { fresh: false })
        } catch {
          // 会话读不到（无权限/不存在）：只展示原型，不阻塞页面。
          return
        }
      }
      if (cancelled) return
      useSessionStore.getState().setActiveSession(sessionId)
    }
    void open()
    return () => {
      cancelled = true
    }
  }, [sessionId])

  // 原型加载由事件驱动（见 spec-loader.ts）：打开会话加载一次；工作区 product-spec/
  // 下的文件变化时加载（防抖合并连发的事件）；流式结束、socket 重连时各补一次，兜住事件可能漏掉的变更。
  const specLoaderRef = useRef<SpecLoader | null>(null)
  useEffect(() => {
    setSpec(null)
    if (!sessionId) return
    const loader = createSpecLoader({
      load: (signal) => loadSpecFromSession(sessionId, signal),
      onChange: setSpec,
      timeoutMs: SPEC_LOAD_TIMEOUT_MS,
      retryDelaysMs: SPEC_INITIAL_RETRY_DELAYS_MS,
      isComplete: isSpecComplete,
    })
    specLoaderRef.current = loader
    let debounceTimer: ReturnType<typeof setTimeout> | undefined
    const onFilesChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string; filePath?: string }>).detail
      if (detail?.sessionId !== sessionId || !isSpecFileChange(detail.filePath)) return
      clearTimeout(debounceTimer)
      debounceTimer = setTimeout(loader.run, SPEC_RELOAD_DEBOUNCE_MS)
    }
    window.addEventListener("blade:workspace-files-changed", onFilesChanged)
    loader.run()
    return () => {
      window.removeEventListener("blade:workspace-files-changed", onFilesChanged)
      clearTimeout(debounceTimer)
      loader.dispose()
      if (specLoaderRef.current === loader) specLoaderRef.current = null
    }
  }, [sessionId])

  const prevStreamingRef = useRef(isStreaming)
  useEffect(() => {
    if (prevStreamingRef.current && !isStreaming) specLoaderRef.current?.run()
    prevStreamingRef.current = isStreaming
  }, [isStreaming])

  // 断线期间的文件变更不会补推：重连成功后补一次加载。
  const lastConnectedAt = useConnectionStore((s) => s.lastConnectedAt)
  const prevConnectedAtRef = useRef(lastConnectedAt)
  useEffect(() => {
    if (prevConnectedAtRef.current !== null && lastConnectedAt !== prevConnectedAtRef.current) {
      specLoaderRef.current?.run()
    }
    prevConnectedAtRef.current = lastConnectedAt
  }, [lastConnectedAt])

  // spec 变化时对齐模块/故事选择：保留仍存在的旧选择/全选
  useEffect(() => {
    if (!spec) return
    const allMods = spec.modules.map((m) => m.id)
    const allStories = spec.userStories.map((s) => s.id)
    setModuleIds((prev) => resolveSel(prev, allMods))
    setCfg((c) => {
      const sids = resolveSel(c.storyIds, allStories)
      return sids === c.storyIds ? c : { ...c, storyIds: sids }
    })
  }, [spec])

  const syncDrawerUrl = useCallback((patch: Partial<{ chat: boolean; controls: boolean; progress: boolean }>) => {
    const params = new URLSearchParams(window.location.search)
    if (patch.chat != null) updateOpenParam(params, "chat", patch.chat)
    if (patch.controls != null) updateOpenParam(params, "controls", patch.controls)
    if (patch.progress != null) updateOpenParam(params, "progress", patch.progress)
    const query = params.toString()
    const next = `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`
    window.history.replaceState(window.history.state, "", next)
  }, [])
  const toggleChatOpen = useCallback(() => {
    setChatOpen((open) => {
      const next = !open
      syncDrawerUrl({ chat: next })
      return next
    })
  }, [syncDrawerUrl])
  const toggleRightOpen = useCallback(() => {
    setRightOpen((open) => {
      const next = !open
      syncDrawerUrl({ controls: next })
      return next
    })
  }, [syncDrawerUrl])
  const setProgressOpen = useCallback(
    (open: boolean) => {
      setBottomOpen(open)
      syncDrawerUrl({ progress: open })
    },
    [syncDrawerUrl],
  )
  const switchEliteSession = useCallback(
    (nextSessionId: string) => {
      if (nextSessionId === sessionId) return
      navigate(
        `/sol/elite-design/sess/${encodeURIComponent(nextSessionId)}${window.location.search}${window.location.hash}`,
      )
    },
    [navigate, sessionId],
  )

  return (
    <div className="elite-studio-shell">
      {sessionId && <StudioFactorySidebar sessionId={sessionId} projectId={projectId} />}
      <div
        className={`elite-studio-root${rightOpen ? "" : " right-closed"}${chatOpen ? "" : " left-closed"}`}
      >
        {/* 左栏：设计对话（可收起，收起后原型铺满） */}
        <aside className="rail rail-left">
          {showSessionList && (
            <EliteDesignSessionList
              activeSessionId={sessionId}
              isLoading={eliteSessionsQuery.isLoading}
              sessions={eliteSessions}
              onSelect={switchEliteSession}
            />
          )}
          <div className="elite-chat-head">设计对话</div>
          {sessionId && <ChatView sessionId={sessionId} />}
        </aside>
        {/* 左栏开合拉手 */}
        <button
          type="button"
          className="edge-tab edge-tab-v edge-tab-left"
          title={chatOpen ? "收起对话" : "展开对话"}
          onClick={toggleChatOpen}
        >
          <Chevron dir={chatOpen ? "left" : "right"} />
        </button>

        {/* 中央：原型铺满 */}
        <main className="stage-col">
          {statusCopy && (
            <div className={`elite-design-status elite-design-status-${statusCopy.tone}`}>
              <span className="elite-design-status-dot" aria-hidden="true" />
              <div className="elite-design-status-copy">
                <div className="elite-design-status-title">{statusCopy.title}</div>
                <div className="elite-design-status-detail">{statusCopy.detail}</div>
              </div>
            </div>
          )}
          {!spec ? (
            <div className="elite-empty">
              <div className="elite-empty-title">原型尚未生成</div>
              <p className="elite-empty-sub">
                这个会话还没有产出可播放的原型。等智能体生成产品原型后，这里会自动显示可交互的演示。
              </p>
            </div>
          ) : appMode === "free" ? (
            <FreeStage spec={spec} />
          ) : tab === "data" ? (
            <DataFlowView spec={spec} />
          ) : (
            <GuidedStage
              spec={spec}
              mode={tab}
              storyIds={cfg.storyIds}
              showAssumptions={cfg.showAssumptions}
              moduleIds={moduleIds}
              stepMs={SPEED_MS[cfg.speed]}
              subtitleFs={SUBTITLE_FS[cfg.subtitleSize]}
              autoPlay={autoPlay}
              showBottom={bottomOpen}
              onToggleBottom={() => setProgressOpen(false)}
              onNextView={() => setTab(tab === "module" ? "story" : tab === "story" ? "data" : "module")}
            />
          )}
          {spec && appMode === "demo" && tab !== "data" && !bottomOpen && (
            <button
              type="button"
              className="edge-tab edge-tab-h edge-tab-bottom-closed"
              title="展开底部进度条"
              onClick={() => setProgressOpen(true)}
            >
              <Chevron dir="up" />
            </button>
          )}
        </main>

        {spec && (
          <>
            {/* 右栏开合拉手 */}
            <button
              type="button"
              className="edge-tab edge-tab-v edge-tab-right"
              title={rightOpen ? "收起控制台" : "展开控制台"}
              onClick={toggleRightOpen}
            >
              <Chevron dir={rightOpen ? "right" : "left"} />
            </button>
            {/* 右栏：控制台 */}
            <aside className="rail rail-right">
              <ControlPanel
                spec={spec}
                appMode={appMode}
                setAppMode={setAppMode}
                tab={tab}
                setTab={setTab}
                cfg={cfg}
                setCfg={setCfg}
                moduleIds={moduleIds}
                setModuleIds={setModuleIds}
              />
            </aside>
          </>
        )}
      </div>
    </div>
  )
}

function EliteDesignSessionList({
  activeSessionId,
  isLoading,
  sessions,
  onSelect,
}: {
  activeSessionId?: string
  isLoading: boolean
  sessions: EliteDesignSession[]
  onSelect: (sessionId: string) => void
}) {
  return (
    <section className="elite-session-list" aria-label="EliteDesign 原型列表">
      <div className="elite-session-list-head">
        <span>原型列表</span>
        <span className="elite-session-list-count">{sessions.length}</span>
      </div>
      <div className="elite-session-list-body">
        {isLoading ? (
          <div className="elite-session-list-empty">加载中...</div>
        ) : sessions.length === 0 ? (
          <div className="elite-session-list-empty">暂无原型会话</div>
        ) : (
          sessions.map((session) => (
            <button
              key={session.id}
              type="button"
              className={`elite-session-item${session.id === activeSessionId ? " active" : ""}`}
              onClick={() => onSelect(session.id)}
            >
              <div className="elite-session-item-top">
                <span className={`elite-session-status elite-session-status-${session.status}`}>
                  {formatEliteSessionStatus(session.status)}
                </span>
                <span className="elite-session-time">{formatRelativeTime(session.updated_at)}</span>
              </div>
              <div className="elite-session-title">{session.intent || "未命名原型"}</div>
            </button>
          ))
        )}
      </div>
    </section>
  )
}

function formatEliteSessionStatus(status: string): string {
  if (status === "running" || status === "created") return "编辑中"
  if (status === "waiting_for_input") return "待确认"
  if (status === "failed") return "失败"
  if (status === "interrupted") return "已中断"
  return "完成"
}

function formatRelativeTime(isoStr: string): string {
  try {
    const date = new Date(isoStr)
    const diffMin = Math.floor((Date.now() - date.getTime()) / 60_000)
    if (diffMin < 1) return "刚刚"
    if (diffMin < 60) return `${diffMin} 分钟前`
    const diffHour = Math.floor(diffMin / 60)
    if (diffHour < 24) return `${diffHour} 小时前`
    const diffDay = Math.floor(diffHour / 24)
    if (diffDay < 7) return `${diffDay} 天前`
    return date.toLocaleDateString("zh-CN")
  } catch {
    return isoStr
  }
}
