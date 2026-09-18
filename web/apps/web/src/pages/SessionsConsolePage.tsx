import { BladeApiError } from "@blade-hq/agent-client"
import { useAuthStore } from "@/agent"
import { stopConsoleSession } from "@/agent/api/sessions"
import { reasoningLevelLabel } from "@/agent/lib/reasoning-levels"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Grid2X2,
  List,
  Maximize,
  Minimize,
  Monitor,
  RefreshCw,
  Square,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useLocation } from "wouter"
import {
  fetchConsole,
  fetchConsoleUsers,
  type ConsoleCard,
  type ConsoleSnapshot,
  type SandboxResource,
} from "./session-console-api"
import "./session-console.css"
import {
  MonitorHousing,
  RollingNumber,
  number,
  bytes,
  clock,
} from "./console-visuals"
import { SandboxConsoleView } from "./SandboxConsoleView"

const labels: Record<string, string> = {
  live: "运行中",
  stale: "已失联",
  waiting: "等待输入",
  completed: "已完成",
  failed: "失败",
  interrupted: "已中断",
}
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
function duration(seconds: number) {
  const total = Math.max(0, Math.floor(seconds))
  return `${Math.floor(total / 3600)
    .toString()
    .padStart(2, "0")}:${Math.floor((total % 3600) / 60)
    .toString()
    .padStart(2, "0")}:${(total % 60).toString().padStart(2, "0")}`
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
  const root = useRef<HTMLElement>(null)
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
      if (e.key === "Escape") {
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
      await root.current?.requestFullscreen()
    } catch {
      /* Fixed presentation layout also works without the browser fullscreen API. */
    }
  }
  return (
    <section
      ref={root}
      className={`session-console ${presentation ? "console-presentation" : ""}`}
    >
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
                  <select
                    aria-label="筛选用户"
                    value={owner}
                    onChange={(e) => change(() => setOwner(e.target.value))}
                  >
                    <option value="all">全部用户</option>
                    <option value={user?.id}>我的会话</option>
                    {users.data?.items
                      .filter((u) => u.id !== user?.id)
                      .map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.display_name || u.username}
                        </option>
                      ))}
                  </select>
                )}
              </>
            )}
            <select
              aria-label="筛选状态"
              value={state}
              onChange={(e) => change(() => setState(e.target.value))}
            >
              <option value="all">全部状态</option>
              <option value="running">运行中与失联</option>
              <option value="live">实时运行</option>
              <option value="stale">已失联</option>
              <option value="waiting">等待输入</option>
              <option value="completed">已完成</option>
              <option value="failed">失败</option>
              <option value="active">近期活跃</option>
              <option value="error">需要关注</option>
            </select>
            {effectiveMode === "cards" && (
              <>
                <select
                  aria-label="卡片密度"
                  value={size}
                  onChange={(e) =>
                    change(() => setSize(Number(e.target.value)))
                  }
                >
                  <option value={12}>12 张 / 页</option>
                  <option value={24}>24 张 / 页</option>
                  <option value={40}>40 张 / 页</option>
                </select>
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
              {effectiveMode === "cards"
                ? "本节点全部沙盒会话"
                : "本节点沙盒会话"}{" "}
              · {clock(data?.sampled_at)}
            </span>
          </div>
          {data && data.status !== "ready" && (
            <p className="console-warning">
              {data.status === "resources_unavailable"
                ? "沙盒资源采集暂不可用，业务指标仍按已采集记录展示。"
                : "采集尚未完整，当前数字仅代表已采集记录。"}
            </p>
          )}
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
                  <span className={`console-state state-${item.run_state}`}>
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
    </section>
  )
}

function Summary({ data }: { data: ConsoleSnapshot }) {
  const backfilling =
    !!data.backfilling_sessions || data.status === "catching_up"
  const stats = [
    ["展示会话", data.total, "个"],
    ["实时运行", data.live, "个"],
    [
      "近一分钟平均生成速度",
      data.totals.calls === 0 ? null : data.totals.tokens_per_second,
      "Token/s",
    ],
    [
      data.totals.estimated_turns ? "累计轮次 · 含历史估算" : "累计完成轮次",
      backfilling && !data.totals.completed_turns
        ? null
        : data.totals.completed_turns,
      "轮",
    ],
    [
      "累计产物",
      backfilling && !data.totals.artifact_files
        ? null
        : data.totals.artifact_files,
      "份",
    ],
  ] as const
  return (
    <>
      <div className="console-summary">
        {stats.map(([label, value, unit]) => (
          <div key={label}>
            <span>{label}</span>
            <strong>
              <RollingNumber value={number(value, 1)} />
              <small>{unit}</small>
            </strong>
          </div>
        ))}
      </div>
      {data.status !== "ready" && (
        <output className="console-warning">
          {data.status === "resources_unavailable"
            ? "沙盒资源采集暂不可用。"
            : data.status === "starting"
              ? "正在准备首份统计…"
              : data.status !== "catching_up"
                ? "部分采集数据不可用或已过期，资源数值仅供参考。"
                : ""}
          {backfilling &&
            `历史补采中${data.backfilling_sessions ? ` · 还有 ${data.backfilling_sessions} 个会话` : ""}，累计数暂不完整。`}
        </output>
      )}
    </>
  )
}
function Computer({
  item,
  resources,
  presentation,
  elapsedExtra,
  animate,
  currentUserId,
  admin,
  onRefresh,
  navigate,
}: {
  item: ConsoleCard
  resources: Record<string, SandboxResource>
  presentation: boolean
  elapsedExtra: number
  animate: boolean
  currentUserId?: string
  admin: boolean
  onRefresh: () => void
  navigate: (path: string) => void
}) {
  const resource = resources[item.resource_ids[0]]
  return (
    <article
      className={`console-computer state-${item.run_state}${animate && item.run_state === "live" ? " is-animating" : ""}`}
      aria-label={presentation ? item.number : item.intent || item.number}
    >
      <MonitorHousing
        actions={
          <SessionActions
            item={item}
            currentUserId={currentUserId}
            admin={admin}
            onRefresh={onRefresh}
            navigate={navigate}
          />
        }
      >
        <div className="computer-title">
          <span className="computer-light" />
          <span title={presentation ? item.number : item.intent || item.number}>
            {presentation ? item.number : item.intent || item.number}
          </span>
          <small className="computer-status">
            {labels[item.run_state] ?? "状态未知"}
            {item.run_state === "live" && (
              <span className="computer-elapsed" title="本轮运行时长">
                <RollingNumber
                  value={duration(
                    item.elapsed_seconds +
                      (Number.isFinite(elapsedExtra) ? elapsedExtra : 0),
                  )}
                />
              </span>
            )}
          </small>
        </div>
        <div className="computer-identity">
          <span title={item.display_name || item.username}>
            {presentation
              ? "匿名会话"
              : item.display_name || item.username || "未知用户"}
          </span>
          <span title={item.model}>
            {presentation ? "" : item.model || "默认模型"}
          </span>
          <span>
            {presentation
              ? ""
              : `思考：${item.reasoning_level === "default" ? "模型默认" : item.reasoning_level ? reasoningLevelLabel(item.reasoning_level) : "未记录"}`}
          </span>
        </div>
        <div className="computer-screen">
          <div className="computer-rate">
            <span title="近一分钟成功请求的真实输出 Token 总和除以对应生成耗时总和">
              近一分钟平均生成速度
            </span>
            <strong>
              <RollingNumber
                value={
                  item.metrics.calls === 0
                    ? "—"
                    : number(item.metrics.tokens_per_second, 1)
                }
              />
              <small>Token/s</small>
            </strong>
            <span>{item.metrics.decode_samples} 个有效请求样本</span>
          </div>
          <span className="computer-sample-note">
            {item.backfilling
              ? "历史补采中 · 累计数尚未完整"
              : item.incomplete
                ? "部分历史缺少统计信息"
                : item.metrics.calls === 0
                  ? "暂无已完成调用样本"
                  : item.metrics.usage_samples < item.metrics.calls
                    ? "部分调用缺少 Token 用量"
                    : "基于已完成调用，非实时速度"}
          </span>
          <div className="computer-counters">
            <span>
              {item.metrics.estimated_turns
                ? "累计轮次 · 含估算"
                : "累计完成轮次"}
              <b>
                <RollingNumber
                  value={
                    (item.backfilling || item.incomplete) &&
                    !item.metrics.completed_turns
                      ? "—"
                      : number(item.metrics.completed_turns)
                  }
                />
              </b>
            </span>
            <span>
              累计产物
              <b>
                <RollingNumber
                  value={
                    (item.backfilling || item.incomplete) &&
                    !item.metrics.artifact_files
                      ? "—"
                      : number(item.metrics.artifact_files)
                  }
                />
              </b>
            </span>
            <span>
              近一分钟调用
              <b>
                <RollingNumber value={number(item.metrics.calls)} />
              </b>
            </span>
          </div>
          <div className="computer-resource">
            {resource ? (
              <>
                <div>
                  <span>
                    {resource.sessions > 1
                      ? `共享沙盒 · ${resource.sessions} 个会话`
                      : "沙盒资源"}
                    {item.resource_ids.length > 1
                      ? ` · 共 ${item.resource_ids.length} 台`
                      : ""}
                  </span>
                  <span>{resource.stale ? "已过期" : ""}</span>
                </div>
                <div>
                  <span>
                    CPU <RollingNumber value={number(resource.cpu_cores, 1)} />{" "}
                    核
                  </span>
                  <span>
                    内存 <RollingNumber value={bytes(resource.memory_bytes)} />{" "}
                    /{" "}
                    {!resource.memory_limit_known
                      ? "—"
                      : resource.memory_limit_bytes == null
                        ? "未限制"
                        : bytes(resource.memory_limit_bytes)}
                  </span>
                </div>
                {resource.memory_limit_known &&
                  resource.memory_limit_bytes != null &&
                  resource.memory_limit_bytes > 0 &&
                  resource.memory_bytes != null && (
                    <div className="computer-memory-track" aria-hidden="true">
                      <span
                        style={{
                          width: `${Math.min(100, Math.max(0, (resource.memory_bytes / resource.memory_limit_bytes) * 100))}%`,
                        }}
                      />
                    </div>
                  )}
                <div>
                  <span>读取 {bytes(resource.read_bytes_s)}/s</span>
                  <span>写入 {bytes(resource.write_bytes_s)}/s</span>
                </div>
              </>
            ) : (
              <span>未关联到可采集沙盒</span>
            )}
          </div>
        </div>
      </MonitorHousing>
    </article>
  )
}

function SessionActions({
  item,
  currentUserId,
  admin,
  onRefresh,
  navigate,
}: {
  item: ConsoleCard
  currentUserId?: string
  admin: boolean
  onRefresh: () => void
  navigate: (path: string) => void
}) {
  const stop = useMutation({
    mutationFn: () => stopConsoleSession(item.id!),
    onSuccess: onRefresh,
  })
  useEffect(() => {
    if (item.run_state !== "live") stop.reset()
  }, [item.run_state, stop.reset])
  if (!item.id) return null
  const own = !admin || item.user_id === currentUserId
  return (
    <div className="computer-actions">
      {own && (
        <button type="button" onClick={() => navigate(`/chat/${item.id}`)}>
          <ArrowUpRight size={13} />
          进入会话
        </button>
      )}
      {(admin || own) && item.run_state === "live" && (
        <button
          type="button"
          disabled={stop.isPending || stop.isSuccess}
          onClick={() => stop.mutate()}
        >
          <Square size={12} />
          {stop.isPending || stop.isSuccess ? "正在停止…" : "停止运行"}
        </button>
      )}
      {stop.isError && (
        <span role="alert">
          {stop.error instanceof BladeApiError && stop.error.status === 403
            ? "没有停止此会话的权限"
            : "停止失败，请重试"}
        </span>
      )}
    </div>
  )
}
