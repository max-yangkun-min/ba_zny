import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { useLocation, useParams, useSearch } from "wouter"
import { ChatView, sessionsApi, useChatStore, useSessionStore } from "@/agent"
import { Chevron } from "@/components/elite-design/studio/components/Chevron"
import { StudioFactorySidebar } from "@/components/elite-design/StudioFactorySidebar"
import { loadSpecFromSession } from "@/components/elite-design/studio/data/load-spec"
import {
  INITIAL_SPEC_POLL_STATE,
  nextSpecPollStep,
  type SpecPollState,
} from "@/components/elite-design/studio/data/spec-poll"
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

type EliteDesignSession = Awaited<ReturnType<typeof sessionsApi.listSessions>>[number]

// spec 轮询的快/慢间隔，以及“连续这么多次（流式结束后）结果不变就退避到慢心跳”
// 的阈值。设计智能体还在写 spec.json 时用快间隔把更新及时拉进来；一旦不再流式、
// 且结果连续 N 次与上一次成功加载一致（或从没产出过 spec 的失败会话连续 N 次为空），
// 就退避到慢心跳，否则完成态会话会每 2.5s 全量重拉所有屏幕 HTML + JSON.stringify
// 比较，在弱机上持续吃 CPU（issue #2151）。
//
// 退避而不彻底停：慢心跳仍以低频兜底，另一个 tab 更新同一会话、或断线重连只走
// 历史回放（无流式边缘）时，也能在一个心跳周期内自愈拉到新 spec，满足“流式与
// 历史结果一致”的不变量，不必依赖精确捕捉每一种重新拉起信号。
//
// 退避只认这一个稳定阈值，不用会话终态做捷径：终态会话首次加载时若某个屏幕/
// 资源请求瞬时失败，loadSpecFromSession 会返回一个非空但残缺的 spec（失败的
// 资源被当作缺失内容），只采样一次就退避会把面板长时间停在残缺状态。
const SPEC_POLL_MS = 2500
const SPEC_POLL_IDLE_MS = 30_000
const SPEC_POLL_STABLE_STOP = 3
// 单轮加载上限：超过就中止本轮、按瞬时失败处理并续排下一轮，避免某个挂起的请求
// 卡死串行心跳。取值宽到健康网络下正常加载（约 1~2s）绝不会触发，又能兜住真挂起。
const SPEC_POLL_TIMEOUT_MS = 20_000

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
  // 供轮询定时器闭包读到最新的流式状态，而不必因它变化重启定时器（重启会打断计数）。
  const streamingRef = useRef(isStreaming)
  streamingRef.current = isStreaming
  const statusCopy = getDesignStatusCopy(sessionStatus, isStreaming, Boolean(spec))
  const showSessionList = currentPath.startsWith("/sol/elite-design/sess/")
  const eliteSessionsQuery = useQuery({
    queryKey: ["elite-design-sessions"],
    queryFn: () => sessionsApi.listSessions(undefined, "elite-design"),
    enabled: showSessionList,
    refetchInterval: 10_000,
  })

  // spec 轮询状态（成功基线 + 是否加载过 + 稳定计数）。用 ref 跨轮询重启保留，
  // 使 specPollNonce 重新拉起时不丢“最近一次成功”的基线。停/续决策见 spec-poll.ts。
  const specPollStateRef = useRef<SpecPollState>(INITIAL_SPEC_POLL_STATE)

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

  // 换会话时重置 spec 基线。单独成一个 effect（只依赖 sessionId），这样下面
  // 因流式恢复重新拉起轮询时不会误清空当前原型。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在会话切换时重置基线；sessionId 是有意的触发依赖，虽未在 body 中读取
  useEffect(() => {
    specPollStateRef.current = INITIAL_SPEC_POLL_STATE
    setSpec(null)
  }, [sessionId])

  // 流式从无到有时把轮询重新拉起：设计对话里用户再发一轮，spec 可能被改写。
  const [specPollNonce, setSpecPollNonce] = useState(0)
  const prevStreamingRef = useRef(isStreaming)
  useEffect(() => {
    if (isStreaming && !prevStreamingRef.current) setSpecPollNonce((n) => n + 1)
    prevStreamingRef.current = isStreaming
  }, [isStreaming])

  // 智能体写 spec.json 后轮询加载；内容变化才 setSpec（引用稳定，不打断演示）。
  // 一旦不再流式、且结果连续 N 次不变就退避到慢心跳——见 issue #2151：完成态会话
  // 若一直每 2.5s 全量重拉所有屏幕 HTML 并 JSON.stringify 比较，是纯浪费，会在弱机
  // 上持续占用 CPU。慢心跳仍兜底跨 tab/重连的更新；流式恢复时由 specPollNonce
  // 即时切回快轮询，不必等心跳。
  // biome-ignore lint/correctness/useExhaustiveDependencies: specPollNonce 是有意的“重新拉起轮询”触发依赖，不在 body 中读取；streaming 由 ref 读最新值，不进依赖数组以免重启定时器
  useEffect(() => {
    if (!sessionId) return
    let stop = false
    // 重新拉起轮询时保留“最近一次成功”的基线，只把稳定计数归零重新数。
    specPollStateRef.current = { ...specPollStateRef.current, stableCount: 0 }
    let timer = 0 as ReturnType<typeof setTimeout> | 0
    const clear = () => {
      if (timer) {
        clearTimeout(timer)
        timer = 0
      }
    }
    // 串行轮询：上一轮 loadSpecFromSession 完成后才排下一轮，不用 setInterval。
    // loadSpecFromSession 要拉 spec.json + 每个屏幕 HTML + 引用的资源，耗时可能
    // 超过间隔；固定间隔会让多轮请求重叠、乱序返回，甚至有一条更旧的在途请求
    // 落地把陈旧内容渲染上去（issue #2151 review）。串行链保证同一时刻只有一个
    // 在途请求，从构造上消除重叠与乱序。稳定后用慢间隔续排（心跳），不彻底停。
    const tick = async () => {
      // 在发起请求前后都看一眼流式状态：一次轮询若跨越了“流式结束”这条边界
      // （请求发起时智能体还在写、返回时已停），它拿到的可能是写入完成前的
      // 陈旧样本，不能算作“流式结束后的稳定确认”。
      const streamingAtStart = streamingRef.current
      // 给每轮加载设上限并中止：串行链里如果某个请求永久挂起（BladeClient 请求
      // 本身不设超时），await 永不返回，下一次 setTimeout 就永远排不上、心跳死掉，
      // 稳定会话再也拉不到跨 tab/重连的更新（issue #2151 review）。中止后 load 抛错
      // 被其内部 catch 吞掉、返回 null，本轮按“瞬时失败”处理，链继续。
      const ac = new AbortController()
      const abortTimer = setTimeout(() => ac.abort(), SPEC_POLL_TIMEOUT_MS)
      const next = await loadSpecFromSession(sessionId, ac.signal).finally(() =>
        clearTimeout(abortTimer),
      )
      if (stop) return
      const spannedStreaming = streamingAtStart || streamingRef.current
      const step = nextSpecPollStep(
        specPollStateRef.current,
        { json: next ? JSON.stringify(next) : null, spannedStreaming },
        SPEC_POLL_STABLE_STOP,
      )
      specPollStateRef.current = step.state
      if (step.render && next) setSpec(next)
      timer = setTimeout(tick, step.settled ? SPEC_POLL_IDLE_MS : SPEC_POLL_MS)
    }
    void tick()
    return () => {
      stop = true
      clear()
    }
  }, [sessionId, specPollNonce])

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
              sessions={eliteSessionsQuery.data ?? []}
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
