import {
  type CreateVibeCodingSessionParams,
  type VibeCodingSessionStatus,
  createVibeCodingSession,
  deleteVibeCodingSession,
  listVibeCodingSessionsStatus,
  startVibeCodingService,
  stopVibeCodingService,
} from "@agent/core/api/vibe-coding"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Code2, ExternalLink, Loader2, Plus, Square, Trash2, Triangle } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

function formatDateTime(value: string) {
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value))
}

const CODING_TEMPLATES: { id: string; label: string }[] = [
  { id: "basic-app", label: "基本应用" },
]

// -- 新建弹窗 --

interface CreateModalProps {
  onClose: () => void
  onCreated: () => void
}

function CreateModal({ onClose, onCreated }: CreateModalProps) {
  const [name, setName] = useState("")
  const [template, setTemplate] = useState("basic-app")

  const mutation = useMutation({
    mutationFn: (params: CreateVibeCodingSessionParams) => createVibeCodingSession(params),
    onSuccess: () => {
      onCreated()
      onClose()
    },
  })

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    mutation.mutate({ name: name.trim() || undefined, coding_template: template || "basic-app" })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
      <div className="w-full max-w-sm rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-6 shadow-xl">
        <h2 className="mb-4 text-base font-semibold text-[hsl(var(--foreground))]">新建 Vibe Coding 项目</h2>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <label className="text-sm text-[hsl(var(--muted-foreground))]">项目名称</label>
            <input
              className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="我的项目"
              autoFocus
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label className="text-sm text-[hsl(var(--muted-foreground))]">编码模版</label>
            <select
              className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
              value={template}
              onChange={(e) => setTemplate(e.target.value)}
            >
              {CODING_TEMPLATES.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          </div>
          {mutation.error && (
            <p className="text-xs text-red-400">{(mutation.error as Error).message}</p>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg px-4 py-2 text-sm text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={mutation.isPending}
              className="flex items-center gap-1.5 rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:opacity-60"
            >
              {mutation.isPending && <Loader2 size={14} className="animate-spin" />}
              创建
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

// -- session 卡片 --

interface SessionCardProps {
  item: VibeCodingSessionStatus
  onToggle: (sessionId: string, running: boolean) => void
  toggling: boolean
  onDelete: (sessionId: string) => void
  deleting: boolean
}

interface ServiceRowProps {
  label: string
  port: number | null
  running: boolean
  toggling?: boolean
  onToggle?: () => void
  visitUrl?: string
}

function ServiceRow({ label, port, running, toggling, onToggle, visitUrl }: ServiceRowProps) {
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="w-12 shrink-0 text-[hsl(var(--muted-foreground))]">{label}</span>
      <span className="w-12 shrink-0 font-mono text-[hsl(var(--foreground))]">
        {port ?? <span className="text-[hsl(var(--muted-foreground))]">未分配</span>}
      </span>
      <span
        className={[
          "flex w-12 shrink-0 items-center gap-1 font-medium",
          running ? "text-green-400" : "text-[hsl(var(--muted-foreground))]",
        ].join(" ")}
      >
        <span
          className={[
            "size-1.5 shrink-0 rounded-full",
            running ? "bg-green-400" : "bg-[hsl(var(--muted-foreground))]",
          ].join(" ")}
        />
        {running ? "运行" : "停止"}
      </span>
      <div className="ml-auto flex items-center gap-1">
        {onToggle && (
          <button
            type="button"
            disabled={toggling}
            onClick={onToggle}
            className={[
              "flex items-center gap-1 rounded px-2 py-0.5 font-medium transition-colors disabled:opacity-50",
              running
                ? "bg-red-500/10 text-red-400 hover:bg-red-500/20"
                : "bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/20",
            ].join(" ")}
          >
            {toggling ? (
              <Loader2 size={10} className="animate-spin" />
            ) : running ? (
              <Square size={10} />
            ) : (
              <Triangle size={10} className="rotate-90" />
            )}
            {running ? "停止" : "启动"}
          </button>
        )}
        {visitUrl && running && (
          <a
            href={visitUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1 rounded bg-[hsl(var(--muted))] px-2 py-0.5 text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--muted))]/80"
          >
            <ExternalLink size={10} />
            访问
          </a>
        )}
      </div>
    </div>
  )
}

function SessionCard({ item, onToggle, toggling, onDelete, deleting }: SessionCardProps) {
  return (
    <div className="group flex flex-col gap-2.5 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 transition-shadow hover:shadow-md">
      {/* 名称 + 模版 + 编辑按钮 */}
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-[hsl(var(--foreground))]">
            {item.name || item.session_id}
          </p>
          <span className="font-mono text-xs text-[hsl(var(--muted-foreground))]">
            {CODING_TEMPLATES.find((t) => t.id === item.coding_template)?.label ?? (item.coding_template || "—")}
          </span>
        </div>
        <a
          href={`/chat/${item.session_id}`}
          target="_blank"
          rel="noopener noreferrer"
          className="shrink-0 rounded-lg p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
          title="进入对话"
        >
          <Code2 size={15} />
        </a>
      </div>

      {/* 服务行 */}
      <div className="flex flex-col gap-1.5 rounded-lg bg-[hsl(var(--muted))]/50 px-3 py-2">
        <ServiceRow
          label="调试"
          port={item.test_port}
          running={item.running}
          toggling={toggling}
          onToggle={() => onToggle(item.session_id, item.running)}
          visitUrl={`http://localhost:${item.test_port}`}
        />
        <ServiceRow
          label="部署"
          port={item.deploy_port}
          running={item.deploy_running ?? false}
        />
      </div>

      {/* 底部：session_id + 删除按钮 */}
      <div className="flex items-center justify-between">
        <button
          type="button"
          disabled={deleting}
          onClick={() => onDelete(item.session_id)}
          className="invisible flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))] opacity-0 transition-all hover:bg-red-500/10 hover:text-red-400 disabled:opacity-30 group-hover:visible group-hover:opacity-100"
          title="删除项目"
        >
          {deleting ? <Loader2 size={10} className="animate-spin" /> : <Trash2 size={10} />}
          删除
        </button>
        <p className="font-mono text-[10px] text-[hsl(var(--muted-foreground))]/50">
          {item.session_id}
        </p>
      </div>
    </div>
  )
}

// -- 主页面 --

export function VibeCodingPage() {
  const queryClient = useQueryClient()
  const [showCreate, setShowCreate] = useState(false)
  const [togglingIds, setTogglingIds] = useState<Set<string>>(new Set())
  const [deletingIds, setDeletingIds] = useState<Set<string>>(new Set())

  const { data: sessions = [], isLoading } = useQuery({
    queryKey: ["vibe-coding-sessions"],
    queryFn: listVibeCodingSessionsStatus,
    refetchInterval: 10_000,
  })

  function invalidate() {
    queryClient.invalidateQueries({ queryKey: ["vibe-coding-sessions"] })
  }

  async function handleDelete(sessionId: string) {
    setDeletingIds((prev) => new Set(prev).add(sessionId))
    try {
      await deleteVibeCodingSession(sessionId)
      invalidate()
    } finally {
      setDeletingIds((prev) => {
        const next = new Set(prev)
        next.delete(sessionId)
        return next
      })
    }
  }

  async function handleToggle(sessionId: string, running: boolean) {
    setTogglingIds((prev) => new Set(prev).add(sessionId))
    try {
      if (running) {
        await stopVibeCodingService(sessionId)
      } else {
        await startVibeCodingService(sessionId)
      }
      invalidate()
    } catch (err) {
      toast.error((err as Error).message || "操作失败")
    } finally {
      setTogglingIds((prev) => {
        const next = new Set(prev)
        next.delete(sessionId)
        return next
      })
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-[hsl(var(--background))]">
      {/* 顶部栏 */}
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-8 py-4">
        <div>
          <h1 className="text-lg font-semibold text-[hsl(var(--foreground))]">Vibe Coding</h1>
          <p className="mt-0.5 text-sm text-[hsl(var(--muted-foreground))]">
            管理你的编码项目，一键启动测试服务
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowCreate(true)}
          className="flex items-center gap-1.5 rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90"
        >
          <Plus size={15} />
          新建项目
        </button>
      </div>

      {/* 内容区 */}
      <div className="flex-1 px-8 py-6">
        {isLoading ? (
          <div className="flex items-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
            <Loader2 size={15} className="animate-spin" />
            加载中...
          </div>
        ) : sessions.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 pt-20 text-center">
            <div className="flex size-12 items-center justify-center rounded-xl bg-[hsl(var(--muted))]">
              <Triangle size={20} className="rotate-90 text-[hsl(var(--muted-foreground))]" />
            </div>
            <p className="text-sm text-[hsl(var(--muted-foreground))]">
              还没有 Vibe Coding 项目，点击「新建项目」开始
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {sessions.map((item) => (
              <SessionCard
                key={item.session_id}
                item={item}
                onToggle={handleToggle}
                toggling={togglingIds.has(item.session_id)}
                onDelete={handleDelete}
                deleting={deletingIds.has(item.session_id)}
              />
            ))}
          </div>
        )}
      </div>

      {showCreate && (
        <CreateModal onClose={() => setShowCreate(false)} onCreated={invalidate} />
      )}
    </div>
  )
}
