import { BladeApiError } from "@blade-hq/agent-client"
import { useAuthStore } from "@/agent"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@blade-hq/ui/composites/select"
import { PortalContainerProvider } from "@blade-hq/ui/lib/overlay-container"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ChevronLeft,
  ChevronRight,
  Grid2X2,
  List,
  Maximize,
  Minimize,
  Monitor,
  RefreshCw,
} from "lucide-react"
import { useEffect, useState } from "react"
import { useLocation } from "wouter"
import { fetchConsole, fetchConsoleUsers } from "./session-console-api"
import "./session-console.css"
import { number, clock, consoleSelectTriggerClass } from "./console-visuals"
import { SandboxConsoleView } from "./SandboxConsoleView"
import { ConsoleCollectionStatus } from "./ConsoleCollectionStatus"
import {
  Computer,
  SessionActions,
  Summary,
  labels,
  staleDescription,
} from "./sessions-console/SessionConsoleCards"

function useConsoleClock(enabled: boolean) {
  const [now, setNow] = useState(Date.now)
  const [visible, setVisible] = useState(() => !document.hidden)
  useEffect(() => {
    let timer: number | undefined
    const sync = () => {
      window.clearInterval(timer)
      setVisible(!document.hidden)
      setNow(Date.now())
      if (enabled && !document.hidden)
        timer = window.setInterval(() => setNow(Date.now()), 1000)
    }
    sync()
    document.addEventListener("visibilitychange", sync)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", sync)
    }
  }, [enabled])
  return { now, visible }
}
export function SessionsConsolePage() {
  const queryClient = useQueryClient()
  const user = useAuthStore((s) => s.user)
  const admin = Boolean(user?.is_admin)
  const [mode, setMode] = useState("cards")
  const [perspective, setPerspective] = useState("sessions")
  const [state, setState] = useState("all")
  const [owner, setOwner] = useState("all")
  const [search, setSearch] = useState("")
  const [page, setPage] = useState(1)
  const [size, setSize] = useState(12)
  const [node, setNode] = useState("")
  const [presentation, setPresentation] = useState(false)
  const [rotate, setRotate] = useState(false)
  const [hover, setHover] = useState(false)
  const [anonymous, setAnonymous] = useState(false)
  // 用 state 持有根节点：既用于请求全屏，也要作为下拉弹层的挂载点喂给 PortalContainerProvider。
  const [root, setRoot] = useState<HTMLElement | null>(null)
  const [, navigate] = useLocation()
  const effectiveMode = admin ? mode : "list"
  const isSandbox = admin && perspective === "sandboxes"
  const users = useQuery({
    queryKey: ["session-console-users", user?.id],
    queryFn: ({ signal }) => fetchConsoleUsers(signal),
    retry: false,
    enabled: admin && !anonymous && !isSandbox,
    staleTime: 60_000,
  })
  const query = useQuery({
    queryKey: [
      "session-console",
      user?.id,
      admin,
      effectiveMode,
      owner,
      state,
      search,
      page,
      size,
      anonymous,
    ],
    queryFn: ({ signal }) =>
      fetchConsole(
        {
          admin,
          mode: effectiveMode,
          node,
          user: owner,
          state,
          search,
          page,
          size,
          presentation: anonymous,
        },
        signal,
      ),
    refetchInterval: (q) =>
      q.state.error instanceof BladeApiError &&
      [401, 403, 409].includes(q.state.error.status)
        ? false
        : q.state.error
          ? 30_000
          : 5_000,
    refetchIntervalInBackground: false,
    retry: false,
    enabled: Boolean(user?.id) && !isSandbox,
  })
  const data = query.isError ? undefined : query.data
  const { now, visible } = useConsoleClock(
    !isSandbox &&
      effectiveMode === "cards" &&
      Boolean(data?.items.some((item) => item.run_state === "live")),
  )
  const sampleAge = data
    ? Math.max(0, (now - Date.parse(data.business_watermark)) / 1000)
    : Number.POSITIVE_INFINITY
  const fresh = data?.status === "ready" && sampleAge < 15
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / size))
  useEffect(() => {
    if (data?.node_id && !node) setNode(data.node_id)
  }, [data?.node_id, node])
  useEffect(() => {
    setNode("")
    setPresentation(false)
    setAnonymous(false)
    setPerspective("sessions")
    setOwner(user?.id ? "all" : "")
  }, [user?.id])
  useEffect(() => {
    if (page > pages && data) setPage(pages)
  }, [data, page, pages])
  useEffect(() => {
    if (isSandbox || effectiveMode !== "cards" || !rotate || hover || pages < 2)
      return
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        setPage((p) => (p >= pages ? 1 : p + 1))
      }
    }, 15_000)
    return () => window.clearInterval(timer)
  }, [isSandbox, effectiveMode, rotate, hover, pages])
  useEffect(() => {
    const leave = () => {
      if (!document.fullscreenElement) {
        setPresentation(false)
      }
    }
    const handleEscape = (e: KeyboardEvent) => {
      // 下拉框打开时按 Esc 只关下拉框：Radix 关闭弹层时会 preventDefault，这里据此跳过，
      // 与原生 select 的 Esc 不冒泡到页面一致。
      if (e.key === "Escape" && !e.defaultPrevented) {
        setPresentation(false)
      }
    }
    document.addEventListener("fullscreenchange", leave)
    document.addEventListener("keydown", handleEscape)
    return () => {
      document.removeEventListener("fullscreenchange", leave)
      document.removeEventListener("keydown", handleEscape)
    }
  }, [])
  const change = (fn: () => void) => {
    fn()
    setPage(1)
  }
  async function fullscreen() {
    if (presentation) {
      setPresentation(false)
      if (document.fullscreenElement) await document.exitFullscreen()
      return
    }
    setPresentation(true)
    try {
      await root?.requestFullscreen()
    } catch {
      /* Fixed presentation layout also works without the browser fullscreen API. */
    }
  }
  return (
    <section
      ref={setRoot}
      className={`session-console ${presentation ? "console-presentation" : ""}`}
    >
      {/* 演示模式下根节点是浏览器全屏元素（或 z-index 70 的固定层），挂到 body 的下拉弹层会被遮住，
          所以演示期间把弹层挂到根节点内部。 */}
      <PortalContainerProvider value={presentation ? root : null}>
        <header className="console-header">
          <div>
            <div className="console-eyebrow">
              <Monitor size={14} /> 沙盒会话 · 当前节点
            </div>
            <h1>会话控制台</h1>
            <p>
              {isSandbox
                ? "每一台电脑，都是一个真实沙盒。"
                : "每一台电脑，都是一个独立会话。"}
            </p>
          </div>
          <div className="console-actions">
            {admin && !presentation && (
              <>
                <fieldset className="console-view" aria-label="查看视角">
                  <button
                    type="button"
                    aria-pressed={!isSandbox}
                    onClick={() => change(() => setPerspective("sessions"))}
                  >
                    会话视角
                  </button>
                  <button
                    type="button"
                    aria-pressed={isSandbox}
                    onClick={() => change(() => setPerspective("sandboxes"))}
                  >
                    沙盒视角
                  </button>
                </fieldset>
                <fieldset className="console-view" aria-label="展示方式">
                  <button
                    type="button"
                    aria-pressed={mode === "cards"}
                    onClick={() => change(() => setMode("cards"))}
                  >
                    <Grid2X2 size={15} />
                    卡片
                  </button>
                  <button
                    type="button"
                    aria-pressed={mode === "list"}
                    onClick={() => change(() => setMode("list"))}
                  >
                    <List size={15} />
                    列表
                  </button>
                </fieldset>
              </>
            )}
            <button
              type="button"
              onClick={() =>
                isSandbox
                  ? queryClient.invalidateQueries({
                      queryKey: ["sandbox-console"],
                    })
                  : query.refetch()
              }
              aria-label="刷新"
            >
              <RefreshCw
                size={16}
                className={query.isFetching ? "animate-spin" : ""}
              />
            </button>
            {admin && (
              <button type="button" onClick={() => void fullscreen()}>
                {presentation ? <Minimize size={16} /> : <Maximize size={16} />}
                {presentation ? "退出全屏" : "全屏"}
              </button>
            )}
          </div>
        </header>
        {isSandbox ? (
          <SandboxConsoleView
            key={user?.id}
            mode={effectiveMode}
            anonymous={anonymous}
            onAnonymous={setAnonymous}
          />
        ) : (
          <>
            {admin && data && <Summary data={data} />}
            <div className="console-toolbar">
              {!anonymous && (
                <>
                  <input
                    aria-label="搜索会话"
                    placeholder="搜索会话标题或编号"
                    value={search}
                    onChange={(e) => change(() => setSearch(e.target.value))}
                  />
                  {admin && (
                    <Select
                      value={owner}
                      onValueChange={(v) => change(() => setOwner(v))}
                    >
                      <SelectTrigger
                        aria-label="筛选用户"
                        className={consoleSelectTriggerClass}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">全部用户</SelectItem>
                        {user?.id && (
                          <SelectItem value={user.id}>我的会话</SelectItem>
                        )}
                        {users.data?.items
                          .filter((u) => u.id !== user?.id)
                          .map((u) => (
                            <SelectItem key={u.id} value={u.id}>
                              {u.display_name || u.username}
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  )}
                </>
              )}
              <Select
                value={state}
                onValueChange={(v) => change(() => setState(v))}
              >
                <SelectTrigger
                  aria-label="筛选状态"
                  className={consoleSelectTriggerClass}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部状态</SelectItem>
                  <SelectItem value="running">运行中与未在运行</SelectItem>
                  <SelectItem value="live">实时运行</SelectItem>
                  <SelectItem value="stale">未在运行</SelectItem>
                  <SelectItem value="waiting">等待输入</SelectItem>
                  <SelectItem value="completed">已完成</SelectItem>
                  <SelectItem value="failed">失败</SelectItem>
                  <SelectItem value="active">近期活跃</SelectItem>
                  <SelectItem value="error">需要关注</SelectItem>
                </SelectContent>
              </Select>
              {effectiveMode === "cards" && (
                <>
                  <Select
                    value={String(size)}
                    onValueChange={(v) => change(() => setSize(Number(v)))}
                  >
                    <SelectTrigger
                      aria-label="卡片密度"
                      className={consoleSelectTriggerClass}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="12">12 张 / 页</SelectItem>
                      <SelectItem value="24">24 张 / 页</SelectItem>
                      <SelectItem value="40">40 张 / 页</SelectItem>
                    </SelectContent>
                  </Select>
                  <label>
                    <input
                      type="checkbox"
                      checked={rotate}
                      onChange={(e) => setRotate(e.target.checked)}
                    />
                    自动轮播
                  </label>
                </>
              )}
              {admin && (
                <label>
                  <input
                    type="checkbox"
                    checked={anonymous}
                    onChange={(e) =>
                      change(() => {
                        setAnonymous(e.target.checked)
                        setSearch("")
                        setOwner("all")
                      })
                    }
                  />
                  匿名展示
                </label>
              )}
              <span className="console-fresh">
                <ConsoleCollectionStatus
                  status={data?.status}
                  pending={data?.backfilling_sessions}
                  failed={query.isError}
                />
                {effectiveMode === "cards"
                  ? "本节点全部沙盒会话"
                  : "本节点沙盒会话"}{" "}
                · {clock(data?.sampled_at)}
              </span>
            </div>
            {query.isError ? (
              <div className="console-empty" role="alert">
                会话数据暂时不可用，请刷新重试。
                {String(query.error).includes("node_mismatch") &&
                  "请求切换了节点，请通过固定节点入口访问。"}
              </div>
            ) : query.isPending ? (
              <div className="console-empty" aria-live="polite">
                正在读取会话状态…
              </div>
            ) : !data?.items.length ? (
              <div className="console-empty">
                <Monitor size={36} />
                <h2>暂无符合条件的沙盒会话</h2>
                <p>沙盒会话开始运行后会出现在这里，也可以调整筛选条件。</p>
              </div>
            ) : effectiveMode === "cards" ? (
              <div
                className={`console-grid density-${size}`}
                onMouseEnter={() => setHover(true)}
                onMouseLeave={() => setHover(false)}
              >
                {data.items.map((item) => (
                  <Computer
                    key={item.key}
                    item={item}
                    resources={data.resources ?? {}}
                    presentation={anonymous}
                    elapsedExtra={Math.min(sampleAge, 15)}
                    animate={visible && fresh}
                    currentUserId={user?.id}
                    admin={admin}
                    onRefresh={() => void query.refetch()}
                    navigate={navigate}
                  />
                ))}
              </div>
            ) : (
              <div className="console-list">
                {data.items.map((item) => (
                  <article key={item.key}>
                    <div>
                      <strong>{item.intent || item.number}</strong>
                      <small>
                        {anonymous
                          ? "匿名会话"
                          : item.display_name || item.username || "未知用户"}{" "}
                        · {item.model || "默认模型"} ·{" "}
                        {item.solution_id || "默认方案"}
                      </small>
                      <small>
                        开始于 {new Date(item.created_at).toLocaleString("zh-CN")}
                        {item.run_state === "live"
                          ? ` · 已运行 ${number(item.elapsed_seconds / 60)} 分钟`
                          : ""}
                      </small>
                    </div>
                    <span className={`console-state state-${item.run_state}`} title={item.run_state === "stale" ? staleDescription : undefined}>
                      {labels[item.run_state] ?? "状态未知"}
                    </span>
                    <SessionActions
                      item={item}
                      currentUserId={user?.id}
                      admin={admin}
                      onRefresh={() => void query.refetch()}
                      navigate={navigate}
                    />
                  </article>
                ))}
              </div>
            )}
            <footer className="console-footer">
              <span>
                共 {number(data?.total)} 个会话 · 第 {page} / {pages} 页
                {admin && data
                  ? ` · 真实在线沙盒 ${data.sampled_at.startsWith("0001") ? "—" : data.online_sandboxes} 台（去重）`
                  : ""}
              </span>
              <div>
                <button
                  type="button"
                  aria-label="上一页"
                  disabled={page === 1}
                  onClick={() => setPage((p) => p - 1)}
                >
                  <ChevronLeft size={16} />
                </button>
                <button
                  type="button"
                  aria-label="下一页"
                  disabled={page >= pages}
                  onClick={() => setPage((p) => p + 1)}
                >
                  <ChevronRight size={16} />
                </button>
              </div>
            </footer>
            {admin && data && (
              <p className="console-note">
                轮次与产物按完整会话累计；旧轮次按完成运行段估算，可能包含自动续跑。补采期间显示已确认数量。
                平均生成速度 = 已完成请求的输出 Token 总和 ÷ 对应生成耗时总和；
                仅取近一分钟成功且同时有用量、耗时的请求，不含首字等待与工具执行。
                聊天按全会话统计，因此数值可能不同。缺少样本显示 —。产物按文件去重。{" "}
                共享沙盒资源不代表单个会话独占消耗。
              </p>
            )}
          </>
        )}
      </PortalContainerProvider>
    </section>
  )
}
