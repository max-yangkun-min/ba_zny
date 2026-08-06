import { apiFetch, useAuthStore, userPreferencesApi } from "@/agent"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Check,
  Container,
  Copy,
  Download,
  Loader2,
  Monitor,
  Pencil,
  Trash2,
} from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"

interface DaemonInstance {
  id: string
  machine_id: string
  label: string
  hostname: string | null
  os: string | null
  arch: string | null
  blade_home: string | null
  workspace: string | null
  online: boolean
  allowed_paths: string[]
}

interface DaemonListResponse {
  key: string | null
  instances: DaemonInstance[]
}

interface SandboxLimits {
  persistent_mem_limit: string
  persistent_storage_size: string
  temp_mem_limit: string
  temp_storage_size: string
  cpu_limit_max_cores: number
  pids_limit: number
}

interface SandboxLimitsResponse extends SandboxLimits {
  cpu_cores_range: [number, number]
  pids_range: [number, number]
}

export function RuntimePanel({ backendUrl }: { backendUrl: string }) {
  const queryClient = useQueryClient()
  const serverOrigin = backendUrl || window.location.origin
  const isAdmin = useAuthStore((state) => state.user?.is_admin ?? false)

  const listQuery = useQuery({
    queryKey: ["daemon-list"],
    queryFn: () => apiFetch<DaemonListResponse>("/api/daemon/instances"),
    refetchInterval: 5000,
  })

  const defaultQuery = useQuery({
    queryKey: ["runtime-default"],
    queryFn: () => userPreferencesApi.getUserPreference("runtime.default"),
  })

  const defaultRuntime = defaultQuery.data ?? "sandbox"
  const daemonKey = listQuery.data?.key ?? null
  const instances = listQuery.data?.instances ?? []

  const setDefaultMutation = useMutation({
    mutationFn: (v: string) => userPreferencesApi.setUserPreference("runtime.default", v),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["runtime-default"] }),
  })

  const generateKeyMutation = useMutation({
    mutationFn: () => apiFetch<{ key: string }>("/api/daemon/key", { method: "POST" }),
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: ["daemon-list"] })
      void navigator.clipboard.writeText(data.key)
      toast.success("密钥已生成并复制到剪贴板")
    },
  })

  const revokeKeyMutation = useMutation({
    mutationFn: () => apiFetch("/api/daemon/key", { method: "DELETE" }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["daemon-list"] })
      toast.success("密钥已作废，所有 daemon 将断开")
    },
  })

  return (
    <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
      {/* 选择默认运行时 */}
      <div className="text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]">
        选择默认运行时
      </div>

      <RuntimeCard
        icon={<Container size={16} />}
        name="Blade 沙盒"
        description="Docker 容器运行环境"
        selected={defaultRuntime === "sandbox"}
        onSelect={() => setDefaultMutation.mutate("sandbox")}
      />

      {listQuery.isLoading ? (
        <RuntimeListLoading />
      ) : (
        instances.map((inst) => (
          <DaemonCard
            key={inst.id}
            instance={inst}
            selected={defaultRuntime === inst.id}
            onSelect={() => {
              if (!inst.online) {
                toast.error("该 daemon 当前离线")
                return
              }
              setDefaultMutation.mutate(inst.id)
            }}
            onRefresh={() => void queryClient.invalidateQueries({ queryKey: ["daemon-list"] })}
          />
        ))
      )}

      {/* 底部：密钥 + 启动命令 + 下载 */}
      <div className="space-y-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
        <div className="text-xs font-medium text-[hsl(var(--foreground))]">Daemon 连接</div>

        {/* 密钥 */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <div className="text-[11px] text-[hsl(var(--muted-foreground))]">连接密钥</div>
            {!listQuery.isLoading && daemonKey ? (
              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={() => generateKeyMutation.mutate()}
                  disabled={generateKeyMutation.isPending}
                  className="text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
                >
                  重置
                </button>
                <span className="text-[11px] text-[hsl(var(--border))]">·</span>
                <button
                  type="button"
                  onClick={() => revokeKeyMutation.mutate()}
                  disabled={revokeKeyMutation.isPending}
                  className="text-[11px] text-[hsl(var(--destructive))/0.7] hover:text-[hsl(var(--destructive))]"
                >
                  作废
                </button>
              </div>
            ) : null}
          </div>
          {listQuery.isLoading ? (
            <InlineLoading label="加载连接信息" />
          ) : daemonKey ? (
            <code className="block rounded bg-[hsl(var(--muted))] px-2 py-1 font-mono text-xs text-[hsl(var(--foreground))]">
              {daemonKey}
            </code>
          ) : (
            <button
              type="button"
              onClick={() => generateKeyMutation.mutate()}
              disabled={generateKeyMutation.isPending}
              className="inline-flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:opacity-50"
            >
              {generateKeyMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
              生成密钥
            </button>
          )}
        </div>

        {/* 按系统区分的说明 */}
        {!listQuery.isLoading && daemonKey ? <PlatformInstructions serverOrigin={serverOrigin} daemonKey={daemonKey} /> : null}
      </div>

      {isAdmin ? <SandboxLimitsCard /> : null}
    </div>
  )
}

function SandboxLimitsCard() {
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<SandboxLimits | null>(null)

  const limitsQuery = useQuery({
    queryKey: ["sandbox-limits"],
    queryFn: () => apiFetch<SandboxLimitsResponse>("/api/admin/sandbox-limits"),
  })

  // 服务端返回的值是编辑框的初值；之后由本地草稿接管，不然每次后台刷新都会把
  // 管理员正在输入的内容冲掉。
  useEffect(() => {
    if (limitsQuery.data && draft === null) {
      const { cpu_cores_range: _c, pids_range: _p, ...values } = limitsQuery.data
      setDraft(values)
    }
  }, [limitsQuery.data, draft])

  const saveMutation = useMutation({
    mutationFn: (values: SandboxLimits) =>
      apiFetch<SandboxLimitsResponse>("/api/admin/sandbox-limits", {
        method: "PUT",
        body: JSON.stringify(values),
        headers: { "Content-Type": "application/json" },
      }),
    onSuccess: (data) => {
      const { cpu_cores_range: _c, pids_range: _p, ...values } = data
      setDraft(values)
      void queryClient.invalidateQueries({ queryKey: ["sandbox-limits"] })
      toast.success("已保存，新建的沙盒立即生效")
    },
    onError: (error: Error) => toast.error(error.message || "保存失败"),
  })

  const cpuRange = limitsQuery.data?.cpu_cores_range ?? [1, 64]
  const pidsRange = limitsQuery.data?.pids_range ?? [128, 16384]

  const update = (patch: Partial<SandboxLimits>) =>
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev))

  return (
    <div className="space-y-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
      <div>
        <div className="flex items-center gap-2">
          <div className="text-xs font-medium text-[hsl(var(--foreground))]">沙盒资源限制</div>
          <span className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
            仅管理员可见
          </span>
        </div>
        <div className="mt-1 text-[11px] leading-4 text-[hsl(var(--muted-foreground))]">
          限制单个沙盒最多能占用多少机器资源。不设上限时，一个跑飞的任务会把整台机器占满，
          所有人都会卡住。
        </div>
      </div>

      {limitsQuery.isLoading || draft === null ? (
        <InlineLoading label="加载资源限制" />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3">
            <LimitField
              label="常驻沙盒内存上限"
              hint="用户电脑，跨会话保留"
              value={draft.persistent_mem_limit}
              onChange={(v) => update({ persistent_mem_limit: v })}
              placeholder="4g"
            />
            <LimitField
              label="常驻沙盒磁盘上限"
              hint="仅部分机器支持，不支持时自动忽略"
              value={draft.persistent_storage_size}
              onChange={(v) => update({ persistent_storage_size: v })}
              placeholder="8G"
            />
            <LimitField
              label="临时沙盒内存上限"
              hint="随会话销毁"
              value={draft.temp_mem_limit}
              onChange={(v) => update({ temp_mem_limit: v })}
              placeholder="768m"
            />
            <LimitField
              label="临时沙盒磁盘上限"
              hint="仅部分机器支持，不支持时自动忽略"
              value={draft.temp_storage_size}
              onChange={(v) => update({ temp_storage_size: v })}
              placeholder="5G"
            />
            <LimitField
              label="CPU 上限（核）"
              hint={`${cpuRange[0]}–${cpuRange[1]}，同时不超过机器核数的一半`}
              value={String(draft.cpu_limit_max_cores)}
              onChange={(v) => update({ cpu_limit_max_cores: Number(v) || 0 })}
              placeholder="4"
              type="number"
            />
            <LimitField
              label="进程数上限"
              hint={`${pidsRange[0]}–${pidsRange[1]}`}
              value={String(draft.pids_limit)}
              onChange={(v) => update({ pids_limit: Number(v) || 0 })}
              placeholder="2048"
              type="number"
            />
          </div>

          <div className="flex items-center justify-between">
            <div className="text-[11px] text-[hsl(var(--muted-foreground))]">
              新建的沙盒立即生效，已有沙盒下次使用时自动跟上，无需重启。
            </div>
            <button
              type="button"
              onClick={() => saveMutation.mutate(draft)}
              disabled={saveMutation.isPending}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:opacity-50"
            >
              {saveMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
              保存
            </button>
          </div>
        </>
      )}
    </div>
  )
}

function LimitField({
  label,
  hint,
  value,
  onChange,
  placeholder,
  type = "text",
}: {
  label: string
  hint: string
  value: string
  onChange: (value: string) => void
  placeholder: string
  type?: "text" | "number"
}) {
  return (
    <label className="space-y-1">
      <div className="text-[11px] text-[hsl(var(--foreground))]">{label}</div>
      <input
        type={type}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-xs text-[hsl(var(--foreground))] outline-none focus:border-[hsl(var(--ring))]"
      />
      <div className="text-[10px] text-[hsl(var(--muted-foreground))]">{hint}</div>
    </label>
  )
}

function InlineLoading({ label }: { label: string }) {
  return (
    <div className="inline-flex items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
      <Loader2 size={12} className="animate-spin" />
      {label}
    </div>
  )
}

function RuntimeListLoading() {
  return (
    <div className="flex items-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-3 text-xs text-[hsl(var(--muted-foreground))]">
      <Loader2 size={14} className="animate-spin" />
      正在加载 daemon 运行时...
    </div>
  )
}

function DaemonCard({
  instance,
  selected,
  onSelect,
  onRefresh,
}: {
  instance: DaemonInstance
  selected: boolean
  onSelect: () => void
  onRefresh: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [labelDraft, setLabelDraft] = useState(instance.label)

  const deleteMutation = useMutation({
    mutationFn: () =>
      apiFetch(`/api/daemon/instances/${instance.id}`, { method: "DELETE" }),
    onSuccess: () => {
      onRefresh()
      toast.success("daemon 已删除")
    },
    onError: () => toast.error("删除失败，daemon 可能在线"),
  })

  const renameMutation = useMutation({
    mutationFn: (label: string) =>
      apiFetch(`/api/daemon/instances/${instance.id}`, {
        method: "PATCH",
        body: JSON.stringify({ label }),
        headers: { "Content-Type": "application/json" },
      }),
    onSuccess: () => {
      setEditing(false)
      onRefresh()
    },
  })

  return (
    <button
      type="button"
      onClick={onSelect}
      className={`flex w-full items-center gap-3 rounded-xl border-2 px-4 py-3 text-left transition-colors ${
        selected
          ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary))/0.05]"
          : instance.online
            ? "border-[hsl(var(--border))] bg-[hsl(var(--card))] hover:border-[hsl(var(--primary))/0.4]"
            : "border-[hsl(var(--border))] bg-[hsl(var(--card))] opacity-60"
      }`}
    >
      <div
        className={`shrink-0 rounded-lg p-2 ${
          selected
            ? "bg-[hsl(var(--primary))/0.1] text-[hsl(var(--primary))]"
            : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]"
        }`}
      >
        <Monitor size={16} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          {editing ? (
            <input
              type="text"
              value={labelDraft}
              onChange={(e) => setLabelDraft(e.target.value)}
              onBlur={() => {
                if (labelDraft.trim()) renameMutation.mutate(labelDraft.trim())
                else setEditing(false)
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && labelDraft.trim()) renameMutation.mutate(labelDraft.trim())
                if (e.key === "Escape") setEditing(false)
                e.stopPropagation()
              }}
              onClick={(e) => e.stopPropagation()}
              className="rounded border border-[hsl(var(--ring))] bg-transparent px-1 py-0.5 text-sm font-medium text-[hsl(var(--foreground))] outline-none"
            />
          ) : (
            <>
              <span className="text-sm font-medium text-[hsl(var(--foreground))]">
                {instance.label}
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  setLabelDraft(instance.label)
                  setEditing(true)
                }}
                className="rounded p-0.5 text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
              >
                <Pencil size={10} />
              </button>
            </>
          )}
          {instance.os ? (
            <span className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
              {instance.os}/{instance.arch ?? "?"}
            </span>
          ) : null}
          {instance.online ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-[hsl(var(--swf-success-soft))] px-1.5 py-0.5 text-[10px] font-medium text-[hsl(var(--swf-success))]">
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-[hsl(var(--swf-success))]" />
              在线
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-full bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] font-medium text-[hsl(var(--muted-foreground))]">
              离线
            </span>
          )}
        </div>
        <div className="mt-0.5 flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
          <span className="truncate">
            {instance.online && instance.workspace ? instance.workspace : instance.hostname ?? ""}
          </span>
          <span className="shrink-0 font-mono text-[10px] opacity-50">{instance.machine_id}</span>
        </div>
      </div>
      {!instance.online ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            deleteMutation.mutate()
          }}
          disabled={deleteMutation.isPending}
          className="shrink-0 rounded p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--destructive))/0.1] hover:text-[hsl(var(--destructive))]"
          title="删除"
        >
          <Trash2 size={14} />
        </button>
      ) : null}
      <div
        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${
          selected
            ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary))]"
            : "border-[hsl(var(--border))]"
        }`}
      >
        {selected ? <Check size={12} className="text-[hsl(var(--primary-foreground))]" /> : null}
      </div>
    </button>
  )
}

function RuntimeCard({
  icon,
  name,
  description,
  selected,
  onSelect,
}: {
  icon: React.ReactNode
  name: string
  description: string
  selected: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`flex w-full items-center gap-3 rounded-xl border-2 px-4 py-3 text-left transition-colors ${
        selected
          ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary))/0.05]"
          : "border-[hsl(var(--border))] bg-[hsl(var(--card))] hover:border-[hsl(var(--primary))/0.4]"
      }`}
    >
      <div
        className={`shrink-0 rounded-lg p-2 ${
          selected
            ? "bg-[hsl(var(--primary))/0.1] text-[hsl(var(--primary))]"
            : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]"
        }`}
      >
        {icon}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-[hsl(var(--foreground))]">{name}</span>
          <span className="inline-flex items-center gap-1 rounded-full bg-[hsl(var(--swf-success-soft))] px-1.5 py-0.5 text-[10px] font-medium text-[hsl(var(--swf-success))]">
            <span className="inline-block h-1.5 w-1.5 rounded-full bg-[hsl(var(--swf-success))]" />
            默认
          </span>
        </div>
        <div className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">{description}</div>
      </div>
      <div
        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${
          selected
            ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary))]"
            : "border-[hsl(var(--border))]"
        }`}
      >
        {selected ? <Check size={12} className="text-[hsl(var(--primary-foreground))]" /> : null}
      </div>
    </button>
  )
}

type OsTab = "macOS" | "Linux" | "Windows"

let _cachedArch: string | null = null

function detectArch(): string {
  if (_cachedArch) return _cachedArch
  // Chrome 93+ 支持 userAgentData.getHighEntropyValues，能拿到真实架构
  // 但它是异步的，这里先用同步 fallback，异步结果回来后更新缓存
  const uad = (navigator as { userAgentData?: { architecture?: string } }).userAgentData
  if (uad?.architecture) {
    _cachedArch = uad.architecture === "arm" ? "arm64" : "amd64"
    return _cachedArch
  }
  // fallback: UA 字符串判断
  const ua = navigator.userAgent.toLowerCase()
  if (ua.includes("arm64") || ua.includes("aarch64")) {
    _cachedArch = "arm64"
    return "arm64"
  }
  // macOS Chrome 在 Apple Silicon 上 UA 写 "Intel Mac OS X"，无法区分
  // 用 GL_RENDERER 检测：Apple GPU = arm64
  try {
    const canvas = document.createElement("canvas")
    const gl = canvas.getContext("webgl")
    if (gl) {
      const debugInfo = gl.getExtension("WEBGL_debug_renderer_info")
      if (debugInfo) {
        const renderer = gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) as string
        if (renderer && /apple m\d|apple gpu/i.test(renderer)) {
          _cachedArch = "arm64"
          return "arm64"
        }
      }
    }
  } catch {
    // ignore
  }
  _cachedArch = "amd64"
  return "amd64"
}

function platformForOs(os: OsTab, arch = detectArch()): string {
  switch (os) {
    case "macOS":
      return `darwin-${arch}`
    case "Linux":
      return `linux-${arch}`
    case "Windows":
      return `windows-${arch}`
  }
}

function getInstructions(os: OsTab, serverOrigin: string, key: string, arch = detectArch()) {
  const platform = platformForOs(os, arch)
  const binaryName = os === "Windows" ? "blade.exe" : "blade"
  const downloadUrl = `${serverOrigin}/api/daemon/download/${platform}`
  const downloadCmd = os === "Windows"
    ? `powershell -ExecutionPolicy Bypass -Command "Invoke-WebRequest -Uri '${downloadUrl}' -OutFile '${binaryName}'"`
    : `curl -L ${downloadUrl} -o ${binaryName}`
  const runCmd = os === "Windows"
    ? `blade.exe daemon connect --backend ${serverOrigin} --key ${key} -d`
    : `./blade daemon connect --backend ${serverOrigin} --key ${key} -d`

  switch (os) {
    case "macOS":
      return {
        setup: [
          "# 下载blade运行时",
          downloadCmd,
          "# 解除macOS隔离",
          "xattr -d com.apple.quarantine ./blade",
          "# 添加执行权限",
          "chmod +x ./blade",
        ],
        run: runCmd,
      }
    case "Linux":
      return {
        setup: [
          "# 下载blade运行时",
          downloadCmd,
          "# 添加执行权限",
          "chmod +x ./blade",
        ],
        run: runCmd,
      }
    case "Windows":
      return {
        setup: [
          "# 下载blade运行时",
          downloadCmd,
        ],
        run: runCmd,
      }
  }
}


function PlatformInstructions({ serverOrigin, daemonKey }: { serverOrigin: string; daemonKey: string }) {
  const currentOs = detectPlatform().startsWith("darwin") ? "macOS"
    : detectPlatform().startsWith("windows") ? "Windows" : "Linux"
  const currentPlatform = platformForOs(currentOs)
  const [copied, setCopied] = useState(false)

  const { setup, run } = getInstructions(currentOs, serverOrigin, daemonKey)
  const allText = [...setup, "# 启动", run].join("\n")

  const handleCopy = async () => {
    await navigator.clipboard.writeText(allText)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <div className="space-y-2">
      {/* 当前系统 */}
      <div className="flex items-center justify-between">
        <div className="text-[11px] text-[hsl(var(--muted-foreground))]">
          当前系统（{platformLabel(currentOs)}）
        </div>
        <div className="flex items-center gap-2">
          <a
            href={`/api/daemon/download/${currentPlatform}`}
            download
            className="inline-flex items-center gap-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
          >
            <Download size={10} />
            下载blade运行时
          </a>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
          >
            {copied ? <Check size={10} /> : <Copy size={10} />}
            {copied ? "已复制" : "复制"}
          </button>
        </div>
      </div>
      <div className="rounded-lg bg-[hsl(var(--muted))] px-3 py-2 font-mono text-[11px] leading-5 text-[hsl(var(--foreground))]">
        {setup.map((line) => (
          <div key={line}>
            {line.startsWith("#") ? (
              <span className="text-[hsl(var(--muted-foreground))]">{line}</span>
            ) : (
              line
            )}
          </div>
        ))}
        {setup.length > 0 ? <div className="text-[hsl(var(--muted-foreground))]"># 启动</div> : null}
        <div>{run}</div>
      </div>

      {/* 其他版本 */}
      <OtherPlatformSection
        serverOrigin={serverOrigin}
        daemonKey={daemonKey}
      />
    </div>
  )
}

const OTHER_OS_OPTIONS = [
  { value: "macOS" as OsTab, label: "macOS" },
  { value: "Linux" as OsTab, label: "Linux" },
  { value: "Windows" as OsTab, label: "Windows" },
]

const ARCH_OPTIONS = [
  { value: "arm64", label: "arm64" },
  { value: "amd64", label: "x86_64" },
]

function OtherPlatformSection({
  serverOrigin,
  daemonKey,
}: {
  serverOrigin: string
  daemonKey: string
}) {
  const [open, setOpen] = useState(true)
  const [selectedOs, setSelectedOs] = useState<OsTab>("Linux")
  const [selectedArch, setSelectedArch] = useState("amd64")
  const [copied, setCopied] = useState(false)

  const targetPlatformKey = `${selectedOs === "macOS" ? "darwin" : selectedOs === "Windows" ? "windows" : "linux"}-${selectedArch}`
  const { setup, run } = getInstructions(selectedOs, serverOrigin, daemonKey, selectedArch)
  const allText = [...setup, "# 启动", run].join("\n")

  const handleCopy = async () => {
    await navigator.clipboard.writeText(allText)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <div className="space-y-2">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
      >
        {open ? "收起其他版本 ▴" : "其他版本 ▾"}
      </button>
      {open ? (
        <div className="space-y-2 rounded-lg border border-[hsl(var(--border))] p-3">
          <div className="flex items-center gap-2">
            <select
              value={selectedOs}
              onChange={(e) => setSelectedOs(e.target.value as OsTab)}
              className="rounded border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1 text-[11px] text-[hsl(var(--foreground))] outline-none"
            >
              {OTHER_OS_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
            <select
              value={selectedArch}
              onChange={(e) => setSelectedArch(e.target.value)}
              className="rounded border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1 text-[11px] text-[hsl(var(--foreground))] outline-none"
            >
              {ARCH_OPTIONS.map((a) => (
                <option key={a.value} value={a.value}>{a.label}</option>
              ))}
            </select>
            <a
              href={`/api/daemon/download/${targetPlatformKey}`}
              download
              className="inline-flex items-center gap-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
            >
              <Download size={10} />
              下载blade运行时
            </a>
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
            >
              {copied ? <Check size={10} /> : <Copy size={10} />}
              {copied ? "已复制" : "复制"}
            </button>
          </div>
          <div className="rounded-lg bg-[hsl(var(--muted))] px-3 py-2 font-mono text-[11px] leading-5 text-[hsl(var(--foreground))]">
            {setup.map((line) => (
              <div key={line}>
                {line.startsWith("#") ? (
                  <span className="text-[hsl(var(--muted-foreground))]">{line}</span>
                ) : (
                  line
                )}
              </div>
            ))}
            {setup.length > 0 ? <div className="text-[hsl(var(--muted-foreground))]"># 启动</div> : null}
            <div>{run}</div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function platformLabel(os: OsTab): string {
  const p = platformForOs(os)
  const arch = p.split("-")[1]
  switch (os) {
    case "macOS": return `mac/${arch}`
    case "Linux": return `linux/${arch}`
    case "Windows": return `win/${arch}`
  }
}

function detectPlatform(): string {
  const ua = navigator.userAgent.toLowerCase()
  let os = "linux"
  if (ua.includes("mac")) os = "darwin"
  else if (ua.includes("win")) os = "windows"
  return `${os}-${detectArch()}`
}
