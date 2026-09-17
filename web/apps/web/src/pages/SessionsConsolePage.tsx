import { BladeApiError } from "@blade-hq/agent-client"
import { useAuthStore } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import {
  Activity,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Grid2X2,
  List,
  Maximize,
  Minimize,
  Monitor,
  RefreshCw,
  X,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useLocation } from "wouter"
import {
  fetchConsole,
  fetchConsoleSeries,
  fetchConsoleUsers,
  type ConsoleCard,
  type ConsoleSnapshot,
  type SandboxResource,
} from "./session-console-api"
import "./session-console.css"

const labels: Record<string, string> = {
  live: "运行中",
  stale: "已失联",
  waiting: "等待输入",
  completed: "已完成",
  failed: "失败",
  interrupted: "已中断",
}
const number = (value: number | null | undefined, digits = 0) =>
  value == null
    ? "—"
    : value.toLocaleString("zh-CN", { maximumFractionDigits: digits })
const bytes = (value: number | null | undefined) =>
  value == null
    ? "—"
    : value >= 1024 ** 3
      ? `${number(value / 1024 ** 3, 1)} GB`
      : value >= 1024 ** 2
        ? `${number(value / 1024 ** 2, 1)} MB`
        : `${number(value / 1024, 1)} KB`
const clock = (value?: string) =>
  !value || value.startsWith("0001")
    ? "等待采集"
    : new Date(value).toLocaleTimeString("zh-CN", { hour12: false })

// Changed digits roll into the real sample; unchanged digits remain still.
function RollingNumber({ value }: { value: string }) {
  return (
    <span className="console-number" aria-label={value}>
      <span aria-hidden="true">
        {Array.from(value, (digit, index) => (
          <span className="console-digit-slot" key={`${value.length - index}`}>
            <span className="console-digit" key={digit}>
              {digit}
            </span>
          </span>
        ))}
      </span>
    </span>
  )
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
  const user = useAuthStore((s) => s.user)
  const admin = Boolean(user?.is_admin)
  const [mode, setMode] = useState("cards")
  const [state, setState] = useState("all")
  const [owner, setOwner] = useState("all")
  const [search, setSearch] = useState("")
  const [page, setPage] = useState(1)
  const [size, setSize] = useState(24)
  const [node, setNode] = useState("")
  const [presentation, setPresentation] = useState(false)
  const [rotate, setRotate] = useState(false)
  const [hover, setHover] = useState(false)
  const [selected, setSelected] = useState<ConsoleCard | null>(null)
  const previousMode = useRef(mode)
  const root = useRef<HTMLElement>(null)
  const [, navigate] = useLocation()
  const effectiveMode = admin ? mode : "list"
  const users = useQuery({
    queryKey: ["session-console-users", user?.id],
    queryFn: ({ signal }) => fetchConsoleUsers(signal),
    retry: false,
    enabled: admin && !presentation,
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
      presentation,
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
          presentation,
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
    enabled: Boolean(user?.id),
  })
  const data = query.isError ? undefined : query.data
  const { now, visible } = useConsoleClock(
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
    setSelected(null)
    setPresentation(false)
    setOwner(user?.id ? "all" : "")
  }, [user?.id])
  useEffect(() => {
    if (page > pages && data) setPage(pages)
  }, [data, page, pages])
  useEffect(() => {
    if (!rotate || hover || selected || pages < 2) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        setPage((p) => (p >= pages ? 1 : p + 1))
      }
    }, 15_000)
    return () => window.clearInterval(timer)
  }, [rotate, hover, selected, pages])
  useEffect(() => {
    const leave = () => {
      if (!document.fullscreenElement) {
        setPresentation(false)
        setMode(previousMode.current)
      }
    }
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (selected) {
          setSelected(null)
          return
        }
        setPresentation(false)
        setMode(previousMode.current)
      }
    }
    document.addEventListener("fullscreenchange", leave)
    document.addEventListener("keydown", handleEscape)
    return () => {
      document.removeEventListener("fullscreenchange", leave)
      document.removeEventListener("keydown", handleEscape)
    }
  }, [selected])
  const change = (fn: () => void) => {
    fn()
    setPage(1)
    setSelected(null)
  }
  async function fullscreen() {
    if (presentation) {
      setPresentation(false)
      setMode(previousMode.current)
      if (document.fullscreenElement) await document.exitFullscreen()
      return
    }
    previousMode.current = mode
    setMode("cards")
    setSelected(null)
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
          <p>每一台电脑，都是一个独立会话。</p>
        </div>
        <div className="console-actions">
          {admin && !presentation && (
            <div className="console-view">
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
            </div>
          )}
          <button
            type="button"
            onClick={() => query.refetch()}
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
      {admin && data && <Summary data={data} />}
      <div className="console-toolbar">
        {!presentation && (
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
              onChange={(e) => change(() => setSize(Number(e.target.value)))}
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
        <span className="console-fresh">
          {effectiveMode === "cards" ? "运行中及今日活动" : "本节点沙盒会话"} ·{" "}
          {clock(data?.sampled_at)}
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
              presentation={presentation}
              elapsedExtra={Math.min(sampleAge, 15)}
              animate={visible && fresh}
              onClick={() => setSelected(item)}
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
                  {item.username || "我的会话"} · {item.model || "默认模型"} ·{" "}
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
              {item.id && (!admin || item.user_id === user?.id) && (
                <button
                  type="button"
                  onClick={() => navigate(`/chat/${item.id}`)}
                >
                  进入
                  <ArrowUpRight size={14} />
                </button>
              )}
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
          统计自 {new Date(data.collection_started_at).toLocaleString("zh-CN")}{" "}
          起 · Token 速度按近一分钟已完成调用计算 · 成果只计已登记文件 ·
          共享沙盒资源不代表单个会话独占消耗。
        </p>
      )}
      {selected && admin && !query.isError && (
        <Details item={selected} node={node} close={() => setSelected(null)} />
      )}
    </section>
  )
}

function Summary({ data }: { data: ConsoleSnapshot }) {
  const stats = [
    ["展示会话", data.total, "个"],
    ["实时运行", data.live, "个"],
    ["输出速度", data.totals.tokens_per_second, "Token/s"],
    ["今日完成轮次", data.totals.completed_turns, "轮"],
    ["今日登记成果", data.totals.artifact_files, "份"],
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
          {data.status === "catching_up"
            ? "业务记录补采中，统计可能暂不完整。"
            : data.status === "starting"
              ? "正在准备首份统计…"
              : "部分采集数据不可用或已过期，资源数值仅供参考。"}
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
  onClick,
}: {
  item: ConsoleCard
  resources: Record<string, SandboxResource>
  presentation: boolean
  elapsedExtra: number
  animate: boolean
  onClick: () => void
}) {
  const resource = resources[item.resource_ids[0]]
  return (
    <button
      type="button"
      className={`console-computer state-${item.run_state}${animate && item.run_state === "live" ? " is-animating" : ""}`}
      onClick={onClick}
      aria-label={`查看${item.number}详情`}
    >
      <div className="computer-frame">
        <div className="computer-title">
          <span className="computer-light" />
          <span>{presentation ? item.number : item.intent || item.number}</span>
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
        <div className="computer-screen">
          <div className="computer-rate">
            <span>输出速度</span>
            <strong>
              <RollingNumber
                value={number(item.metrics.tokens_per_second, 1)}
              />
              <small>Token/s</small>
            </strong>
          </div>
          <div className="computer-counters">
            <span>
              完成轮次
              <b>
                <RollingNumber value={number(item.metrics.completed_turns)} />
              </b>
            </span>
            <span>
              登记成果
              <b>
                <RollingNumber value={number(item.metrics.artifact_files)} />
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
              <span>资源暂不可用 · 等待沙盒分配或采集</span>
            )}
          </div>
        </div>
        <div className="computer-chin">
          <span>{item.number}</span>
          <span>{item.incomplete ? "记录补采中" : "仅展示状态与数字"}</span>
        </div>
      </div>
      <div className="computer-stand" />
    </button>
  )
}
function Details({
  item,
  node,
  close,
}: { item: ConsoleCard; node: string; close: () => void }) {
  const query = useQuery({
    queryKey: ["console-series", node, item.key],
    queryFn: ({ signal }) => fetchConsoleSeries(item.key, node, signal),
    retry: false,
  })
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  return (
    <dialog
      ref={dialog}
      className="console-modal"
      aria-label="会话指标详情"
      onCancel={close}
    >
      <header>
        <h2>{item.number} · 资源趋势</h2>
        <button type="button" onClick={close} aria-label="关闭详情">
          <X size={20} />
        </button>
      </header>
      <p>近 15 分钟 · 共享沙盒数值不按会话平均分配</p>
      {query.isPending ? (
        <p>读取趋势中…</p>
      ) : query.isError ? (
        <p role="alert">趋势暂时不可用。</p>
      ) : (
        Object.entries(query.data?.resources ?? {}).map(([id, points]) => {
          const valid = points.filter((p) => p.cpu_cores != null)
          const peak = Math.max(0, ...valid.map((p) => p.cpu_cores ?? 0))
          const max = Math.max(1, peak)
          return (
            <div key={id}>
              <h3>CPU 核心占用</h3>
              {valid.length < 2 ? (
                <p>等待更多样本</p>
              ) : (
                <svg
                  viewBox="0 0 600 120"
                  role="img"
                  aria-label="近十五分钟 CPU 趋势"
                >
                  <polyline
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    points={valid
                      .map(
                        (p, i) =>
                          `${(i / (valid.length - 1)) * 600},${115 - (p.cpu_cores! / max) * 105}`,
                      )
                      .join(" ")}
                  />
                </svg>
              )}
              <small>
                峰值 {number(peak, 1)} 核 · {points.length} 个样本
              </small>
            </div>
          )
        })
      )}
      <p>
        <Activity size={14} />
        有效 Token 用量样本 {item.metrics.usage_samples} / {item.metrics.calls}{" "}
        次调用
      </p>
      <p>
        成果为已登记的文件，同一会话重复改写同一路径只算一份；工具调用、子智能体不另算完成轮次。
      </p>
    </dialog>
  )
}
