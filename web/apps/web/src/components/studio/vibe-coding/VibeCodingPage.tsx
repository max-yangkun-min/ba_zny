import {
  type CreateVibeCodingSessionParams,
  type VibeCodingSessionInfo,
  createVibeCodingSession,
  deleteVibeCodingSession,
  exportVibeCodingSession,
  getVibeCodingSessionDebugStatus,
  getVibeCodingDeployStatus,
  importVibeCodingSession,
  listVibeCodingSessionInfos,
} from "@blade-hq/agent-kit/api/vibe-coding"
import { useMutation, useQuery, useQueryClient, useQueries } from "@tanstack/react-query"
import { Code2, Download, ExternalLink, Loader2, Plus, Trash2, Triangle, Upload } from "lucide-react"
import { toast } from "sonner"
import { type ReactNode, useRef, useState } from "react"

const CODING_TEMPLATES: { id: string; label: string }[] = [
  { id: "basic-app", label: "基本应用" },
  { id: "electron-app", label: "桌面应用" },
  // { id: "single-app", label: "单页应用" },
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
            <label htmlFor="project-name" className="text-sm text-[hsl(var(--muted-foreground))]">项目名称</label>
            <input
              id="project-name"
              className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="我的项目"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="coding-template" className="text-sm text-[hsl(var(--muted-foreground))]">编码模版</label>
            <select
              id="coding-template"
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

// -- 导入弹窗 --

interface ImportModalProps {
  onClose: () => void
  onImported: () => void
}

function ImportModal({ onClose, onImported }: ImportModalProps) {
  const [name, setName] = useState("")
  const [file, setFile] = useState<File | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const mutation = useMutation({
    mutationFn: () => {
      if (!file) throw new Error("请选择文件")
      return importVibeCodingSession(file, name.trim() || undefined)
    },
    onSuccess: () => {
      onImported()
      onClose()
    },
  })

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!file) {
      toast.error("请选择要导入的 zip 文件")
      return
    }
    mutation.mutate()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
      <div className="w-full max-w-sm rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-6 shadow-xl">
        <h2 className="mb-4 text-base font-semibold text-[hsl(var(--foreground))]">导入项目</h2>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="import-file" className="text-sm text-[hsl(var(--muted-foreground))]">选择文件</label>
            <input
              ref={fileInputRef}
              id="import-file"
              type="file"
              accept=".zip"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0] ?? null
                setFile(f)
                if (f && !name) {
                  setName(f.name.replace(/\.zip$/i, ""))
                }
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center gap-2 rounded-lg border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-3 py-2 text-sm text-[hsl(var(--muted-foreground))] hover:border-[hsl(var(--foreground))]/30"
            >
              <Upload size={14} />
              {file ? file.name : "点击选择 .zip 文件"}
            </button>
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="import-name" className="text-sm text-[hsl(var(--muted-foreground))]">项目名称</label>
            <input
              id="import-name"
              className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="我的项目"
            />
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
              disabled={mutation.isPending || !file}
              className="flex items-center gap-1.5 rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:opacity-60"
            >
              {mutation.isPending && <Loader2 size={14} className="animate-spin" />}
              导入
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

// -- session 卡片 --

interface SessionCardProps {
  item: VibeCodingSessionInfo
  deployVersion: string | null
  deployRunning: boolean
  deployPort: number | null
  deployStatusLoading: boolean
  testRunning: boolean | null
  testStatusLoading: boolean
  onDelete: (
    sessionId: string,
    testRunning: boolean,
    deployRunning: boolean,
    testStatusLoading: boolean,
    deployStatusLoading: boolean,
  ) => void
  deleting: boolean
  onExport: (sessionId: string) => void
  exporting: boolean
}

interface ServiceRowProps {
  label: string
  port: number | null
  running: boolean
  visitUrl?: string
  statusText?: ReactNode
}

function ServiceRow({ label, port, running, visitUrl, statusText }: ServiceRowProps) {
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="w-12 shrink-0 text-[hsl(var(--muted-foreground))]">{label}</span>
      <span className="w-12 shrink-0 font-mono text-[hsl(var(--foreground))]">
        {port ?? <span className="text-[hsl(var(--muted-foreground))]">未分配</span>}
      </span>
      <span
        className={[
          "flex w-28 shrink-0 items-center gap-1 font-medium",
          running ? "text-green-400" : "text-[hsl(var(--muted-foreground))]",
        ].join(" ")}
      >
        <span
          className={[
            "size-1.5 shrink-0 rounded-full",
            running ? "bg-green-400" : "bg-[hsl(var(--muted-foreground))]",
          ].join(" ")}
        />
        {statusText ?? (running ? "运行中" : "未运行")}
      </span>
      <div className="ml-auto flex items-center gap-1">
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

function SessionCard({
  item,
  deployVersion,
  deployRunning,
  deployPort,
  deployStatusLoading,
  testRunning,
  testStatusLoading,
  onDelete,
  deleting,
  onExport,
  exporting,
}: SessionCardProps) {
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
          running={testRunning ?? false}
          statusText={
            testStatusLoading ? (
              <Loader2 size={10} className="animate-spin" />
            ) : testRunning
              ? "运行中"
              : "未运行"
          }
          visitUrl={`http://${window.location.hostname}:${item.test_port}`}
        />
        <ServiceRow
          label="部署"
          port={deployPort}
          running={deployRunning}
          statusText={
            deployRunning
              ? `运行中（${deployVersion || "未知"}）`
              : deployStatusLoading
                  ? <Loader2 size={10} className="animate-spin" />
                  : deployVersion
                    ? "未运行"
                    : "未发布"
          }
          visitUrl={
            deployRunning && deployPort ? `http://${window.location.hostname}:${deployPort}` : undefined
          }
        />
      </div>

      {/* 底部：session_id + 操作按钮 */}
      <div className="flex items-center justify-between">
        <p className="font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
          {deployVersion ? `${deployVersion}` : "未发布"}
        </p>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={exporting}
            onClick={() => onExport(item.session_id)}
            className="invisible flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))] opacity-0 transition-all hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))] disabled:opacity-30 group-hover:visible group-hover:opacity-100"
            title="导出项目"
          >
            {exporting ? <Loader2 size={10} className="animate-spin" /> : <Download size={10} />}
            导出
          </button>
          <button
            type="button"
            disabled={deleting}
            onClick={() =>
              onDelete(item.session_id, Boolean(testRunning), deployRunning, Boolean(testStatusLoading), deployStatusLoading)
            }
            className="invisible flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))] opacity-0 transition-all hover:bg-red-500/10 hover:text-red-400 disabled:opacity-30 group-hover:visible group-hover:opacity-100"
            title="删除项目"
          >
            {deleting ? <Loader2 size={10} className="animate-spin" /> : <Trash2 size={10} />}
            删除
          </button>
        </div>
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
  const [showImport, setShowImport] = useState(false)
  const [deletingIds, setDeletingIds] = useState<Set<string>>(new Set())
  const [exportingIds, setExportingIds] = useState<Set<string>>(new Set())

  const { data: sessions = [], isLoading: isSessionsLoading } = useQuery({
    queryKey: ["vibe-coding-sessions"],
    queryFn: listVibeCodingSessionInfos,
    refetchInterval: 10_000,
  })
  const debugStatusQueries = useQueries({
    queries: sessions.map((session) => ({
      queryKey: ["vibe-coding-debug-status", session.session_id],
      queryFn: () => getVibeCodingSessionDebugStatus(session.session_id),
      refetchInterval: 10_000,
      enabled: !!session.session_id,
    })),
  })
  const deployStatusQueries = useQueries({
    queries: sessions.map((session) => ({
      queryKey: ["vibe-coding-deploy-status", session.session_id],
      queryFn: () => getVibeCodingDeployStatus(session.session_id),
      refetchInterval: 10_000,
      enabled: !!session.session_id,
    })),
  })
  const deployStatusMap = Object.fromEntries(
    sessions.map((session, index) => {
      const query = deployStatusQueries[index]
      return [session.session_id, query]
    }),
  ) as Record<
    string,
    {
      data?: { deploy_running: boolean; deploy_version: string | null; deploy_port: number | null }
      isLoading: boolean
    }
  >
  const debugStatusMap = Object.fromEntries(
    sessions.map((session, index) => {
      const query = debugStatusQueries[index]
      return [session.session_id, query]
    }),
  ) as Record<
    string,
    {
      data?: { running: boolean }
      isLoading: boolean
    }
  >

  function invalidate() {
    queryClient.invalidateQueries({ queryKey: ["vibe-coding-sessions"] })
    queryClient.invalidateQueries({ queryKey: ["vibe-coding-debug-status"] })
    queryClient.invalidateQueries({ queryKey: ["vibe-coding-deploy-status"] })
  }

  async function handleDelete(
    sessionId: string,
    testRunning: boolean,
    deployRunning: boolean,
    testStatusLoading: boolean,
    deployStatusLoading: boolean,
  ) {
    if (testStatusLoading || deployStatusLoading) {
      toast.error("服务状态正在同步中，请稍后再试。")
      return
    }
    if (testRunning || deployRunning) {
      toast.error("当前有服务正在运行，请先停止测试/部署服务后再删除。")
      return
    }
    if (!window.confirm(`确认要删除项目 ${sessionId} 吗？删除后不可恢复。`)) {
      return
    }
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

  async function handleExport(sessionId: string) {
    setExportingIds((prev) => new Set(prev).add(sessionId))
    try {
      await exportVibeCodingSession(sessionId)
    } catch (err) {
      toast.error(`导出失败: ${(err as Error).message}`)
    } finally {
      setExportingIds((prev) => {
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
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowImport(true)}
            className="flex items-center gap-1.5 rounded-lg border border-[hsl(var(--border))] px-4 py-2 text-sm font-medium text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted))]"
          >
            <Upload size={15} />
            导入项目
          </button>
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="flex items-center gap-1.5 rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90"
          >
            <Plus size={15} />
            新建项目
          </button>
        </div>
      </div>

      {/* 内容区 */}
      <div className="flex-1 px-8 py-6">
        {isSessionsLoading ? (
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
            {sessions.map((item) => {
              const debugStatusQuery = debugStatusMap[item.session_id]
              return (
                <SessionCard
                  key={item.session_id}
                  item={item}
                  deployVersion={deployStatusMap[item.session_id]?.data?.deploy_version ?? null}
                  deployRunning={deployStatusMap[item.session_id]?.data?.deploy_running ?? false}
                  deployPort={deployStatusMap[item.session_id]?.data?.deploy_port ?? null}
                  deployStatusLoading={deployStatusMap[item.session_id]?.isLoading ?? true}
                  testRunning={debugStatusQuery?.data?.running ?? null}
                  testStatusLoading={debugStatusQuery?.isLoading ?? true}
                  onDelete={handleDelete}
                  deleting={deletingIds.has(item.session_id)}
                  onExport={handleExport}
                  exporting={exportingIds.has(item.session_id)}
                />
              )
            })}
          </div>
        )}
      </div>

      {showCreate && (
        <CreateModal onClose={() => setShowCreate(false)} onCreated={invalidate} />
      )}
      {showImport && (
        <ImportModal onClose={() => setShowImport(false)} onImported={invalidate} />
      )}
    </div>
  )
}
