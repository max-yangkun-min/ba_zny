import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { BarChart3, RefreshCw, Play, Settings2 } from "lucide-react"
import { Fragment, useEffect, useMemo, useState } from "react"
import { apiFetch } from "@/agent/api/client"

type Range = { start?: string; end?: string }
type Session = {
  id: string
  title?: string
  user_id?: string
  created_at?: string
  updated_at?: string
}
type Item = Record<string, unknown>
type ListResponse = { items: Item[] }
type Overview = {
  analyzed: boolean
  latest_batch?: {
    id?: string
    finished_at?: string
    started_at?: string
    session_count?: number
    status?: string
  }
  latest_run?: { status?: string; error?: string }
  coverage?: {
    analyzed_sessions?: number
    total_sessions?: number
    uninspected_note?: string
  }
}
type Settings = {
  auto_enabled: boolean
  run_at_utc: string
  run_at_beijing: string
}
const queryString = ({ start, end }: Range) =>
  start || end
    ? `?${new URLSearchParams({ ...(start ? { start } : {}), ...(end ? { end } : {}) })}`
    : ""

function SessionList({ sessions }: { sessions: Session[] }) {
  if (!sessions.length)
    return (
      <span className="text-[hsl(var(--muted-foreground))]">暂无贡献会话</span>
    )
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1">
      {sessions.map((session) => (
        <span key={session.id} className="inline-flex items-center gap-1">
          <a
            className="text-primary underline"
            href={`/history/${encodeURIComponent(session.id)}`}
          >
            <span className="inline-block max-w-[24rem] truncate align-bottom" title="会话标题已隐藏详情">
              {session.title || "未命名会话"}
            </span>
          </a>
          <a
            className="text-xs text-[hsl(var(--muted-foreground))] underline"
            href={`/debug/${encodeURIComponent(session.id)}`}
          >
            调试
          </a>
        </span>
      ))}
    </div>
  )
}

function Table({
  items,
  columns,
}: {
  items: Item[]
  columns: Array<[string, string]>
}) {
  const [expanded, setExpanded] = useState<number | null>(null)
  const [details, setDetails] = useState<Record<number, Session[]>>({})
  const [loading, setLoading] = useState<number | null>(null)
  async function toggle(item: Item, index: number) {
    if (!item.__link) return
    if (expanded === index) return setExpanded(null)
    setExpanded(index)
    if (details[index]) return
    setLoading(index)
    try {
      const response = await apiFetch<{ items: Session[] }>(String(item.__link))
      setDetails((current) => ({ ...current, [index]: response.items }))
    } finally {
      setLoading(null)
    }
  }
  return (
    <div className="overflow-x-auto rounded-lg border border-[hsl(var(--border))]">
      <table className="w-full text-left text-sm">
        <thead className="bg-[hsl(var(--muted)/0.5)]">
          <tr>
            {columns.map(([key, label]) => (
              <th key={key} className="px-3 py-2 font-medium">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {items.map((item, index) => (
            <Fragment key={String(item.id ?? item.name ?? index)}>
              <tr className="border-t border-[hsl(var(--border))]">
                {columns.map(([key]) => (
                  <td key={key} className="px-3 py-2 align-top">
                    {key === "__link" && item.__link ? (
                      <button
                        type="button"
                        className="text-primary underline"
                        onClick={() => void toggle(item, index)}
                      >
                        {loading === index
                          ? "加载中…"
                          : expanded === index
                            ? "收起"
                            : "查看会话"}
                      </button>
                    ) : key === "sessions" ? (
                      <SessionList
                        sessions={
                          (item.sessions as Session[] | undefined) ?? []
                        }
                      />
                    ) : (
                      key === "failure_rate"
                        ? `${(Number(item[key] ?? 0) * 100).toFixed(1)}%`
                        : ["started_at", "finished_at", "updated_at", "created_at"].includes(key) && item[key]
                          ? new Date(String(item[key])).toLocaleString()
                          : String(item[key] ?? "—")
                    )}
                  </td>
                ))}
              </tr>
              {expanded === index && item.__link ? (
                <tr
                  key={`${String(item.id ?? item.name ?? index)}-details`}
                  className="border-t border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.2)]"
                >
                  <td colSpan={columns.length} className="px-3 py-3">
                    <SessionList sessions={details[index] ?? []} />
                  </td>
                </tr>
              ) : null}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function OpsDashboard() {
  const [range, setRange] = useState<Range>({})
  const [startInput, setStartInput] = useState("")
  const [endInput, setEndInput] = useState("")
  const [auto, setAuto] = useState(false)
  const [time, setTime] = useState("19:00")
  const suffix = queryString(range)
  const client = useQueryClient()
  const overview = useQuery({
    queryKey: ["ops-overview", suffix],
    queryFn: () => apiFetch<Overview>(`/api/admin/ops/overview${suffix}`),
    refetchInterval: (query) =>
      query.state.data?.latest_run?.status === "running" ? 2_000 : false,
    refetchIntervalInBackground: true,
  })
  const tasks = useQuery({
    queryKey: ["ops-tasks", suffix],
    queryFn: () => apiFetch<ListResponse>(`/api/admin/ops/tasks${suffix}`),
  })
  const capabilities = useQuery({
    queryKey: ["ops-capabilities", suffix],
    queryFn: () =>
      apiFetch<ListResponse>(`/api/admin/ops/capabilities${suffix}`),
  })
  const issues = useQuery({
    queryKey: ["ops-issues", suffix],
    queryFn: () => apiFetch<ListResponse>(`/api/admin/ops/issues${suffix}`),
  })
  const detours = useQuery({
    queryKey: ["ops-detours", suffix],
    queryFn: () => apiFetch<ListResponse>(`/api/admin/ops/detours${suffix}`),
  })
  const compare = useQuery({
    queryKey: ["ops-compare", suffix],
    queryFn: () => apiFetch<ListResponse>(`/api/admin/ops/compare${suffix}`),
  })
  const tags = useQuery({
    queryKey: ["ops-tags"],
    queryFn: () => apiFetch<ListResponse>("/api/admin/ops/tags"),
  })
  const settings = useQuery({
    queryKey: ["ops-settings"],
    queryFn: () => apiFetch<Settings>("/api/admin/ops/settings"),
  })
  const batches = useQuery({
    queryKey: ["ops-batches"],
    queryFn: () => apiFetch<ListResponse>("/api/admin/ops/batches"),
    refetchInterval: 5_000,
    refetchIntervalInBackground: true,
  })
  useEffect(() => {
    if (settings.data) {
      setAuto(settings.data.auto_enabled)
      setTime(settings.data.run_at_utc)
    }
  }, [settings.data])
  const resultKeys = useMemo(
    () => [
      "ops-overview",
      "ops-tasks",
      "ops-capabilities",
      "ops-issues",
      "ops-detours",
      "ops-compare",
      "ops-tags",
      "ops-batches",
    ],
    [],
  )
  const trigger = useMutation({
    mutationFn: () =>
      apiFetch<{ batch_id: string }>(`/api/admin/ops/trigger${suffix}`, {
        method: "POST",
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["ops-overview"] })
      void client.invalidateQueries({ queryKey: ["ops-batches"] })
    },
  })
  const save = useMutation({
    mutationFn: () =>
      apiFetch<Settings>("/api/admin/ops/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auto_enabled: auto, run_at_utc: time }),
      }),
    onSuccess: () => settings.refetch(),
  })
  const tagMutation = useMutation({
    mutationFn: ({
      path,
      method,
      body,
    }: {
      path: string
      method: string
      body?: unknown
    }) =>
      apiFetch(path, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["ops-tags"] }),
  })
  useEffect(() => {
    if (
      overview.data?.latest_run?.status &&
      overview.data.latest_run.status !== "running"
    )
      for (const key of resultKeys)
        void client.invalidateQueries({ queryKey: [key] })
  }, [client, overview.data?.latest_run?.status, resultKeys])
  const data = overview.data
  const latestRunStatus = data?.latest_run?.status
  const taskItems = (tasks.data?.items ?? []).map((item) => ({
    ...item,
    __link: `/api/admin/ops/tasks/${encodeURIComponent(String(item.name))}/sessions${suffix}`,
  }))
  const capabilityItems = (capabilities.data?.items ?? []).map((item) => ({
    ...item,
    __link: `/api/admin/ops/capabilities/${encodeURIComponent(String(item.name))}/sessions${suffix}`,
  }))
  const detourItems = (detours.data?.items ?? []).map((item) => ({
    ...item,
    sessions: [
      {
        id: String(item.id),
        title: String(item.title ?? item.id),
        user_id: String(item.user_id ?? ""),
      },
    ],
  }))
  const formatValue = (value: unknown) => {
    if (typeof value !== "string") return value
    const timestamp = Date.parse(value)
    return Number.isNaN(timestamp) ? value : new Date(timestamp).toLocaleString()
  }
  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">会话洞察</h2>
          <p className="text-sm text-[hsl(var(--muted-foreground))]">
            由智能体抽样分析已完成的会话，覆盖率见批次信息。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-sm">
            起始{" "}
            <input
              type="datetime-local"
              className="ml-1 rounded border bg-transparent px-2 py-1"
              value={startInput}
              onChange={(e) => {
                setStartInput(e.target.value)
                setRange((r) => ({
                  ...r,
                  start: e.target.value
                    ? new Date(e.target.value).toISOString()
                    : undefined,
                }))
              }}
            />
          </label>
          <label className="text-sm">
            结束{" "}
            <input
              type="datetime-local"
              className="ml-1 rounded border bg-transparent px-2 py-1"
              value={endInput}
              onChange={(e) => {
                setEndInput(e.target.value)
                setRange((r) => ({
                  ...r,
                  end: e.target.value
                    ? new Date(e.target.value).toISOString()
                    : undefined,
                }))
              }}
            />
          </label>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-md bg-[hsl(var(--primary))] px-3 py-2 text-sm text-white disabled:opacity-50"
            disabled={trigger.isPending || latestRunStatus === "running"}
            onClick={() => trigger.mutate()}
          >
            <Play size={14} />
            手动分析
          </button>
        </div>
      </div>
      {latestRunStatus === "running" ? (
        <p className="rounded-md bg-[hsl(var(--muted))] px-3 py-2 text-sm">
          分析正在进行，完成后会自动刷新所有结果。
        </p>
      ) : null}
      <section className="rounded-lg border border-[hsl(var(--border))] p-4">
        <h3 className="mb-2 font-semibold">分析任务</h3>
        {batches.isError ? <p className="text-sm text-destructive">任务列表加载失败，请稍后重试。</p> : (
          <div className="space-y-1 text-sm">
            {(batches.data?.items ?? []).map((batch) => (
              <div key={String(batch.id)} className="flex flex-wrap gap-x-4 gap-y-1 border-t py-2 first:border-t-0">
                <span>{String(formatValue(batch.started_at))}</span><span>{String(batch.trigger_type) === "daily" ? "自动" : "手动"}</span>
                <span>{{running: "分析中", completed: "已完成", failed: "失败", interrupted: "已中断"}[String(batch.status)] ?? String(batch.status)}</span><span>{String(batch.session_count ?? 0)} 个会话</span>
                {batch.error ? <span className="text-destructive">{String(batch.error)}</span> : null}
              </div>
            ))}
            {!batches.data?.items?.length ? <span className="text-muted-foreground">暂无任务记录</span> : null}
          </div>
        )}
      </section>
      {!data?.analyzed ? (
        <div className="rounded-lg border border-dashed border-[hsl(var(--border))] p-8 text-center">
          <p className="font-medium">尚未分析</p>
          <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
            当前筛选范围还没有分析结果。可在确认范围后手动发起分析。
          </p>
        </div>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <Stat
              label="最近分析"
              value={
                data.latest_batch?.finished_at || data.latest_batch?.started_at
              }
            />
            <Stat label="覆盖会话" value={data.latest_batch?.session_count} />
            <Stat
              label="已细看"
              value={`${data.coverage?.analyzed_sessions ?? 0} / ${data.coverage?.total_sessions ?? 0}`}
            />
          </div>
          {data.coverage?.uninspected_note ? (
            <p className="rounded-md bg-[hsl(var(--muted))] px-3 py-2 text-sm">
              {data.coverage.uninspected_note}
            </p>
          ) : null}
          <section>
            <h3 className="mb-2 flex items-center gap-2 font-semibold">
              <BarChart3 size={16} />
              任务类型
            </h3>
            <Table
              items={taskItems}
              columns={[
                ["name", "类型"],
                ["session_count", "会话数"],
                ["__link", "下钻"],
              ]}
            />
          </section>
          <section>
            <h3 className="mb-2 font-semibold">能力使用</h3>
            <Table
              items={capabilityItems}
              columns={[
                ["name", "能力（别名保持原样）"],
                ["session_count", "会话数"],
                ["__link", "下钻"],
              ]}
            />
          </section>
          <section>
            <h3 className="mb-2 font-semibold">问题清单</h3>
            <Table
              items={issues.data?.items ?? []}
              columns={[
                ["tag", "标签"],
                ["description", "问题"],
                ["root_cause", "根因"],
                ["verification", "验证结论"],
                ["impact_count", "影响次数"],
                ["sessions", "贡献会话"],
              ]}
            />
          </section>
          <section>
            <h3 className="mb-2 font-semibold">绕弯会话</h3>
            <Table
              items={detourItems}
              columns={[
                ["title", "会话"],
                ["user_id", "用户"],
                ["updated_at", "时间"],
                ["stuck_at", "卡在哪"],
                ["sessions", "历史"],
              ]}
            />
          </section>
          <section>
            <h3 className="mb-2 font-semibold">跨批次与版本对比</h3>
            <Table
              items={compare.data?.items ?? []}
              columns={[
                ["started_at", "批次"],
                ["ba_version", "BA 版本"],
                ["sandbox_version", "沙盒版本"],
                ["session_count", "会话数"],
                ["inspected", "已细看"],
                ["detours", "绕弯数"],
                ["failure_count", "失败事件"],
                ["failure_rate", "失败率"],
              ]}
            />
          </section>
        </>
      )}
      <TagManager
        tags={tags.data?.items ?? []}
        onAction={(action) => tagMutation.mutate(action)}
        pending={tagMutation.isPending}
      />
      <section className="rounded-lg border border-[hsl(var(--border))] p-4">
        <h3 className="mb-3 flex items-center gap-2 font-semibold">
          <Settings2 size={16} />
          自动分析设置
        </h3>
        <div className="flex flex-wrap items-center gap-4 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={auto}
              onChange={(e) => setAuto(e.target.checked)}
            />
            每日自动分析
          </label>
          <label>
            运行时间（UTC）{" "}
            <input
              type="time"
              value={time}
              onChange={(e) => setTime(e.target.value)}
              className="ml-1 rounded border bg-transparent px-2 py-1"
            />
          </label>
          <span className="text-[hsl(var(--muted-foreground))]">
            北京时间：{settings.data?.run_at_beijing || "—"}
          </span>
          <button
            type="button"
            className="rounded-md border px-3 py-1.5"
            disabled={save.isPending}
            onClick={() => save.mutate()}
          >
            <RefreshCw size={14} className="mr-1 inline" />
            保存
          </button>
        </div>
        <p className="mt-3 text-xs text-[hsl(var(--muted-foreground))]">
          建议设在北京时间 02:00–07:00（UTC
          18:00–23:00）。实测这段时间几乎没有用户在使用；北京时间 00:00
          前后反而是高峰。
        </p>
      </section>
    </div>
  )
}

function TagManager({
  tags,
  onAction,
  pending,
}: {
  tags: Item[]
  onAction: (action: { path: string; method: string; body?: unknown }) => void
  pending: boolean
}) {
  return (
    <section>
      <h3 className="mb-2 font-semibold">标签管理</h3>
      <div className="overflow-x-auto rounded-lg border border-[hsl(var(--border))]">
        <table className="w-full text-left text-sm">
          <thead className="bg-[hsl(var(--muted)/0.5)]">
            <tr>
              {["名称", "类型", "描述", "来源", "操作"].map((label) => (
                <th key={label} className="px-3 py-2 font-medium">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {tags.map((tag) => (
              <tr
                key={String(tag.id)}
                className="border-t border-[hsl(var(--border))]"
              >
                <td className="px-3 py-2">{String(tag.name)}</td>
                <td className="px-3 py-2">{String(tag.type)}</td>
                <td className="px-3 py-2">{String(tag.description ?? "")}</td>
                <td className="px-3 py-2">{String(tag.source ?? "")}</td>
                <td className="px-3 py-2">
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="underline"
                      disabled={pending}
                      onClick={() => {
                        const name = window.prompt(
                          "新标签名称",
                          String(tag.name),
                        )
                        if (name?.trim())
                          onAction({
                            path: `/api/admin/ops/tags/${tag.id}`,
                            method: "PATCH",
                            body: { name: name.trim() },
                          })
                      }}
                    >
                      重命名
                    </button>
                    <button
                      type="button"
                      className="underline"
                      disabled={pending}
                      onClick={() => {
                        const target = window.prompt("目标标签 ID")
                        if (target && Number.isInteger(Number(target)))
                          onAction({
                            path: `/api/admin/ops/tags/${tag.id}/merge`,
                            method: "POST",
                            body: { target_id: Number(target) },
                          })
                      }}
                    >
                      合并
                    </button>
                    <button
                      type="button"
                      className="text-destructive underline"
                      disabled={pending}
                      onClick={() => {
                        if (window.confirm(`确定删除标签“${tag.name}”？`))
                          onAction({
                            path: `/api/admin/ops/tags/${tag.id}`,
                            method: "DELETE",
                          })
                      }}
                    >
                      删除
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function Stat({ label, value }: { label: string; value: unknown }) {
  return (
    <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
      <div className="text-sm text-[hsl(var(--muted-foreground))]">{label}</div>
      <div className="mt-1 text-xl font-semibold">{String(value ?? "—")}</div>
    </div>
  )
}
