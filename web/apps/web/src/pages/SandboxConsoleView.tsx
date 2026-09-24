import { BladeApiError } from "@blade-hq/agent-client"
import { useQuery } from "@tanstack/react-query"
import { ChevronLeft, ChevronRight, Monitor, Moon } from "lucide-react"
import { useEffect, useState } from "react"
import { useAuthStore } from "@/agent"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@blade-hq/ui/composites/select"
import { ConsoleCollectionStatus } from "./ConsoleCollectionStatus"
import {
  fetchSandboxes,
  fetchConsoleUsers,
  type SandboxCard,
} from "./session-console-api"
import {
  MonitorHousing,
  RollingNumber,
  number,
  bytes,
  clock,
  consoleSelectTriggerClass,
} from "./console-visuals"

const states: Record<string, string> = {
  running: "运行中",
  exited: "已休眠",
  paused: "已暂停",
  created: "待启动",
  restarting: "重启中",
  removing: "移除中",
  dead: "异常停止",
}

export function SandboxConsoleView({
  mode,
  anonymous,
  onAnonymous,
}: {
  mode: string
  anonymous: boolean
  onAnonymous: (value: boolean) => void
}) {
  const user = useAuthStore((s) => s.user)
  const [owner, setOwner] = useState("all")
  const [state, setState] = useState("all")
  const [search, setSearch] = useState("")
  const [size, setSize] = useState(24)
  const [page, setPage] = useState(1)
  const [node, setNode] = useState("")
  const [rotate, setRotate] = useState(false)
  const [hover, setHover] = useState(false)
  const users = useQuery({
    queryKey: ["session-console-users", user?.id],
    queryFn: ({ signal }) => fetchConsoleUsers(signal),
    enabled: !anonymous,
    retry: false,
    staleTime: 60_000,
  })
  const query = useQuery({
    queryKey: [
      "sandbox-console",
      user?.id,
      owner,
      state,
      search,
      size,
      page,
      anonymous,
      node,
    ],
    queryFn: ({ signal }) =>
      fetchSandboxes(
        {
          node,
          user: owner,
          state,
          search,
          size,
          page,
          presentation: anonymous,
        },
        signal,
      ),
    retry: false,
    refetchInterval: (q) =>
      q.state.error instanceof BladeApiError &&
      [401, 403, 409].includes(q.state.error.status)
        ? false
        : q.state.error
          ? 30_000
          : 5_000,
    refetchIntervalInBackground: false,
  })
  const data = query.isError ? undefined : query.data
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / size))
  useEffect(() => {
    if (data?.node_id && !node) setNode(data.node_id)
  }, [data?.node_id, node])
  useEffect(() => {
    if (data && page > pages) setPage(pages)
  }, [data, page, pages])
  useEffect(() => {
    if (mode !== "cards" || !rotate || hover || pages < 2) return
    const timer = window.setInterval(() => {
      if (!document.hidden) setPage((p) => (p >= pages ? 1 : p + 1))
    }, 15_000)
    return () => window.clearInterval(timer)
  }, [mode, rotate, hover, pages])
  const change = (fn: () => void) => {
    fn()
    setPage(1)
  }
  const stats = [
    ["展示沙盒", number(data?.total), "台"],
    ["运行中", number(data?.running), "台"],
    ["休眠 / 暂停", number(data?.sleeping), "台"],
    ["CPU 使用", data?.cpu_samples ? number(data.cpu_cores, 1) : "—", "核"],
    ["内存使用", data?.memory_samples ? bytes(data.memory_bytes) : "—", ""],
  ]
  return (
    <>
      <div className="console-summary">
        {stats.map(([label, value, unit]) => (
          <div key={label}>
            <span>{label}</span>
            <strong>
              <RollingNumber value={value} />
              <small>{unit}</small>
            </strong>
          </div>
        ))}
      </div>
      <div className="console-toolbar">
        {!anonymous && (
          <>
            <input
              aria-label="搜索沙盒"
              placeholder="搜索沙盒 ID 或用户"
              value={search}
              onChange={(e) => change(() => setSearch(e.target.value))}
            />
            <Select
              value={owner}
              onValueChange={(v) => change(() => setOwner(v))}
            >
              <SelectTrigger
                aria-label="筛选沙盒用户"
                className={consoleSelectTriggerClass}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部用户</SelectItem>
                {users.data?.items.map((u) => (
                  <SelectItem key={u.id} value={u.id}>
                    {u.display_name || u.username || u.id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </>
        )}
        <Select
          value={state}
          onValueChange={(v) => change(() => setState(v))}
        >
          <SelectTrigger
            aria-label="筛选沙盒状态"
            className={consoleSelectTriggerClass}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部状态</SelectItem>
            <SelectItem value="running">运行中</SelectItem>
            <SelectItem value="sleeping">休眠 / 暂停</SelectItem>
            <SelectItem value="other">其他状态</SelectItem>
          </SelectContent>
        </Select>
        <Select
          value={String(size)}
          onValueChange={(v) => change(() => setSize(Number(v)))}
        >
          <SelectTrigger
            aria-label="沙盒每页数量"
            className={consoleSelectTriggerClass}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {[12, 24, 40].map((n) => (
              <SelectItem key={n} value={String(n)}>
                {n} 台 / 页
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {mode === "cards" && (
          <label>
            <input
              type="checkbox"
              checked={rotate}
              onChange={(e) => setRotate(e.target.checked)}
            />
            自动轮播
          </label>
        )}
        <label>
          <input
            type="checkbox"
            checked={anonymous}
            onChange={(e) =>
              change(() => {
                onAnonymous(e.target.checked)
                setOwner("all")
                setSearch("")
              })
            }
          />
          匿名展示
        </label>
        <span className="console-fresh">
          <ConsoleCollectionStatus status={data?.status} failed={query.isError} />
          包含休眠沙盒 · {clock(data?.sampled_at)}
        </span>
      </div>
      {query.isError ? (
        <div className="console-empty" role="alert">
          沙盒数据暂不可用，请刷新重试。
          {query.error instanceof BladeApiError && query.error.status === 409
            ? "请求切换了节点，请使用固定节点入口。"
            : ""}
        </div>
      ) : query.isPending ? (
        <div className="console-empty">正在读取沙盒…</div>
      ) : !data?.items.length ? (
        <div className="console-empty">
          <Monitor size={36} />
          <h2>暂无符合条件的沙盒</h2>
          <p>可以调整用户或状态筛选。</p>
        </div>
      ) : mode === "list" ? (
        <SandboxList
          items={data.items}
          anonymous={anonymous}
          fresh={data.status === "ready"}
        />
      ) : (
        <div
          className={`console-grid density-${size}`}
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => setHover(false)}
          onFocusCapture={() => setHover(true)}
          onBlurCapture={() => setHover(false)}
        >
          {data.items.map((item) => (
            <SandboxComputer
              key={item.key}
              item={item}
              anonymous={anonymous}
              fresh={data.status === "ready"}
            />
          ))}
        </div>
      )}
      <footer className="console-footer">
        <span>
          共 {number(data?.total)} 台 · 第 {page} / {pages} 页
          {data?.other ? ` · 其他状态 ${data.other} 台` : ""}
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
      <p className="console-note">
        每个沙盒只展示一次，包含没有今日会话的沙盒。CPU / 内存合计分别覆盖{" "}
        {number(data?.cpu_samples)} / {number(data?.memory_samples)}{" "}
        台有效样本（运行中 {number(data?.running)} 台）；未采集显示
        —。休眠沙盒不采集实时资源，也不会被本页唤醒。
      </p>
    </>
  )
}

function SandboxComputer({
  item,
  anonymous,
  fresh,
}: { item: SandboxCard; anonymous: boolean; fresh: boolean }) {
  const r = item.resource
  const running = r.state === "running"
  const sleeping = r.state === "exited" || r.state === "paused"
  const valid = running && !r.stale && fresh
  const { owner, id } = sandboxIdentity(item, anonymous)
  const memoryPercent =
    valid && r.memory_bytes != null && r.memory_limit_bytes
      ? Math.min(100, (r.memory_bytes / r.memory_limit_bytes) * 100)
      : null
  return (
    <article
      className={`console-computer sandbox-computer state-${running ? "live" : sleeping ? "sleeping" : "stale"}${valid ? " is-animating" : ""}`}
      aria-label={`沙盒 ${id} ${owner}`}
    >
      <MonitorHousing>
        <div className="computer-title">
          <span className="computer-light" />
          <span title={anonymous ? id : item.id}>沙盒 {id}</span>
          <small>{states[r.state] || r.state || "状态未知"}</small>
        </div>
        <div className="computer-identity">
          <span title={owner}>{owner}</span>
          <span>{item.persistent ? "持久沙盒" : "临时沙盒"}</span>
        </div>
        <div className="computer-screen sandbox-screen">
          {running ? (
            <>
              <div className="sandbox-meters">
                <div>
                  <span>CPU 使用</span>
                  <strong>
                    <RollingNumber
                      value={valid ? number(r.cpu_cores, 1) : "—"}
                    />
                    <small>核</small>
                  </strong>
                </div>
                <div>
                  <span>内存使用</span>
                  <strong>
                    <RollingNumber
                      value={valid ? bytes(r.memory_bytes) : "—"}
                    />
                  </strong>
                </div>
              </div>
              <div className="computer-resource">
                <div>
                  <span>内存上限</span>
                  <span>
                    {!r.memory_limit_known
                      ? "未采集"
                      : r.memory_limit_bytes
                        ? bytes(r.memory_limit_bytes)
                        : "未设限"}
                  </span>
                </div>
                {memoryPercent != null && (
                  <div className="computer-memory-track" aria-hidden="true">
                    <span style={{ width: `${memoryPercent}%` }} />
                  </div>
                )}
                <div>
                  <span>读 {valid ? bytes(r.read_bytes_s) : "—"}/s</span>
                  <span>写 {valid ? bytes(r.write_bytes_s) : "—"}/s</span>
                </div>
                <div>
                  <span>{valid ? "资源实时采样" : "等待有效资源样本"}</span>
                  <span>{clock(r.sampled_at)}</span>
                </div>
              </div>
            </>
          ) : (
            <div className="sandbox-rest">
              <Moon size={25} strokeWidth={1} />
              <strong>{states[r.state] || r.state}</strong>
              <span>
                {sleeping
                  ? "未运行任务 · 不采集实时资源"
                  : "当前状态暂无实时资源"}
              </span>
            </div>
          )}
        </div>
      </MonitorHousing>
    </article>
  )
}

function sandboxIdentity(item: SandboxCard, anonymous: boolean) {
  const owner = anonymous
    ? "匿名用户"
    : item.display_name || item.username || item.user_id || "归属未记录"
  const id = anonymous
    ? item.key.slice(0, 8)
    : item.id?.slice(0, 12) || item.key.slice(0, 8)
  return { owner, id }
}

function SandboxList({
  items,
  anonymous,
  fresh,
}: { items: SandboxCard[]; anonymous: boolean; fresh: boolean }) {
  return (
    <div className="console-table-scroll">
      <table className="console-sandbox-table" aria-label="沙盒列表">
        <thead>
          <tr>
            <th>沙盒</th>
            <th>所属用户</th>
            <th>状态</th>
            <th>CPU 使用</th>
            <th>内存使用</th>
            <th>读取 / 写入</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            const { owner, id } = sandboxIdentity(item, anonymous)
            const r = item.resource
            const valid = fresh && !r.stale && r.state === "running"
            return (
              <tr key={item.key}>
                <td>
                  <span title={anonymous ? id : item.id}>{id}</span>
                  <small>{item.persistent ? "持久沙盒" : "临时沙盒"}</small>
                </td>
                <td>{owner}</td>
                <td>
                  {states[r.state] || r.state || "状态未知"}
                  {r.state === "running" && !valid && (
                    <small>等待有效资源样本</small>
                  )}
                </td>
                <td>
                  {valid && r.cpu_cores != null
                    ? `${number(r.cpu_cores, 1)} 核`
                    : "—"}
                </td>
                <td>{valid ? bytes(r.memory_bytes) : "—"}</td>
                <td>
                  {valid
                    ? `${bytes(r.read_bytes_s)}/s / ${bytes(r.write_bytes_s)}/s`
                    : "—"}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
