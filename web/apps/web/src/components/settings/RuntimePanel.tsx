import { apiFetch, userPreferencesApi } from "@/agent"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type { ReactNode } from "react"
import {
  Check,
  CircleCheck,
  CircleX,
  Copy,
  Download,
  Bot,
  Loader2,
  Monitor,
  Pencil,
  RefreshCw,
  Terminal,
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
  agent_runtimes?: AgentRuntime[]
  daemon_version?: string | null
}

interface AgentRuntime {
  id: string
  provider: string
  protocol: string
  display_name: string
  version?: string
  status: string
  capabilities?: Record<string, boolean>
  diagnostic?: string | null
}

interface PlatformVersionResponse {
  version: string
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

const agentCliWindows = new Map<string, Window>()

export function RuntimePanel({
  backendUrl,
  children,
}: {
  backendUrl: string
  children?: ReactNode
}) {
  const queryClient = useQueryClient()
  const serverOrigin = backendUrl || window.location.origin

  const listQuery = useQuery({
    queryKey: ["daemon-list"],
    queryFn: () => apiFetch<DaemonListResponse>("/api/daemon/instances"),
    refetchInterval: 5000,
  })

  const defaultQuery = useQuery({
    queryKey: ["runtime-default"],
    queryFn: () => userPreferencesApi.getUserPreference("runtime.default"),
  })

  const platformVersionQuery = useQuery({
    queryKey: ["platform-version"],
    queryFn: () => apiFetch<PlatformVersionResponse>("/api/version"),
    staleTime: 5 * 60 * 1000,
  })

  const defaultRuntime = defaultQuery.data ?? (defaultQuery.isFetched ? "sandbox" : undefined)
  const platformVersion = platformVersionQuery.data?.version ?? "平台版本"
  const daemonKey = listQuery.data?.key ?? null
  const instances = listQuery.data?.instances ?? []
  const [computerOrder, setComputerOrder] = useState<string[]>([])
  const currentDaemon = instances.find(
    (instance) =>
      defaultRuntime === instance.id ||
      (typeof defaultRuntime === "string" && defaultRuntime.startsWith(`native:${instance.id}:`)),
  )
  const currentNativeRuntime = currentDaemon?.agent_runtimes?.find(
    (runtime) => defaultRuntime === `native:${currentDaemon.id}:${runtime.id}`,
  )
  const nativeRuntimeKey = typeof defaultRuntime === "string" && defaultRuntime.startsWith("native:")
    ? defaultRuntime.split(":").slice(2).join(":")
    : null
  const currentComputerLoading = Boolean(nativeRuntimeKey && !currentDaemon && listQuery.isLoading)
  const currentComputerName = currentDaemon?.label || (nativeRuntimeKey ? "远程电脑" : defaultRuntime === "sandbox" ? "云电脑沙盒" : "")
  const currentComputerDescription = currentDaemon
    ? currentDaemon.blade_home || currentDaemon.workspace || currentDaemon.hostname || "远程电脑运行环境"
    : defaultRuntime === "sandbox" ? "默认的云端 Blade Agent 沙盒运行环境" : ""
  const currentAgentName = currentDaemon
    ? defaultRuntime === currentDaemon.id
      ? "BladeAgent"
      : currentNativeRuntime?.display_name || "BladeAgent"
    : nativeRuntimeKey || (defaultRuntime === "sandbox" ? "BladeAgent" : "")
  const currentAgentVersion = currentNativeRuntime?.version || (currentComputerLoading ? "版本加载中…" : platformVersion)
  const currentDaemonVersion = currentDaemon
    ? currentDaemon.daemon_version || "legacy"
    : currentComputerLoading
      ? "加载中…"
      : null
  const currentComputerOnline = currentDaemon ? currentDaemon.online : defaultRuntime === "sandbox"
  const currentAgentAvailable = currentDaemon
    ? currentDaemon.online &&
      (!currentNativeRuntime || currentNativeRuntime.status === "ready")
    : defaultRuntime === "sandbox"
  const [selectedComputerId, setSelectedComputerId] = useState("sandbox")

  // 只在「默认电脑换了」时切换选中项，**不跟随在线状态**。
  // 原来把 online 也放进依赖里：那台电脑一掉线，选中项就被弹回沙盒，
  // 用户正在看的那一栏会自己跳走。离线本身在界面上已经标出来了。
  useEffect(() => {
    setSelectedComputerId(currentDaemon?.id ?? "sandbox")
  }, [currentDaemon?.id])

  useEffect(() => {
    const incomingIds = instances.map((instance) => instance.id)
    setComputerOrder((previous) => {
      const retained = previous.filter((id) => incomingIds.includes(id))
      const appended = incomingIds.filter((id) => !previous.includes(id))
      const next = [...retained, ...appended]
      return next.length === previous.length && next.every((id, index) => id === previous[index])
        ? previous
        : next
    })
  }, [instances])

  const orderedInstances = (computerOrder.length > 0 ? computerOrder : instances.map((instance) => instance.id))
    .map((id) => instances.find((instance) => instance.id === id))
    .filter((instance): instance is (typeof instances)[number] => Boolean(instance))

  const setDefaultMutation = useMutation({
    mutationFn: (v: string) => userPreferencesApi.setUserPreference("runtime.default", v),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["runtime-default"] }),
    onError: (error: Error) => toast.error(error.message || "默认电脑设置失败"),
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
      toast.success("密钥已作废，所有已连接电脑将断开")
    },
  })

  const detectAgentsMutation = useMutation({
    mutationFn: (daemonId: string) =>
      apiFetch(`/api/daemon/instances/${daemonId}/runtime-inventory`, { method: "POST" }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["daemon-list"] })
      toast.success("智能体检测完成")
    },
    onError: (error: Error) => toast.error(error.message || "智能体检测失败"),
  })


  return (
    <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
      <div className="rounded-xl border-2 border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-3">
        <div className="text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]">
          当前默认电脑
        </div>
        {defaultQuery.isLoading && defaultRuntime === undefined ? (
          <div className="mt-2 flex items-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
            <Loader2 size={15} className="animate-spin" />
            <span>加载中…</span>
          </div>
        ) : (
        <>
        <div className="mt-1 flex min-w-0 items-center gap-3">
          <div className="shrink-0 rounded-lg bg-[hsl(var(--muted))] p-2 text-[hsl(var(--muted-foreground))]">
            <Monitor size={16} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                {currentComputerName}
              </span>
              <AvailabilityBadge available={currentComputerOnline} loading={currentComputerLoading}>
                {currentComputerOnline ? "电脑在线" : "电脑离线"}
              </AvailabilityBadge>
            </div>
            <div className="mt-0.5 truncate text-xs text-[hsl(var(--muted-foreground))]">
              {currentDaemon?.machine_id
                ? `设备 ID：${currentDaemon.machine_id}`
                : currentComputerDescription}
            </div>
            {currentDaemonVersion ? (
              <div className="mt-0.5 flex min-w-0 items-center gap-3 text-[11px] text-[hsl(var(--muted-foreground))]">
                <span className="shrink-0">连接程序版本：{currentDaemonVersion}</span>
                {currentDaemon?.blade_home ? (
                  <span className="min-w-0 truncate">目录：{currentDaemon.blade_home}</span>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
        <div className="ml-11 mt-2 flex min-w-0 items-center gap-2 border-t border-[hsl(var(--border))] pt-2 text-xs">
          <Bot size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
          <span className="truncate font-medium text-[hsl(var(--foreground))]">{currentAgentName}</span>
          <span className="truncate text-[11px] text-[hsl(var(--muted-foreground))]">
            {currentAgentVersion}
          </span>
          <AvailabilityBadge available={currentAgentAvailable} loading={currentComputerLoading}>
            {currentAgentAvailable ? "智能体可用" : "智能体不可用"}
          </AvailabilityBadge>
        </div>
        </>
        )}
      </div>

      {/* 选择默认电脑 */}
      <div className="text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]">
        选择默认电脑
      </div>

      {listQuery.isLoading ? (
        <RuntimeListLoading />
      ) : (
        <div className="overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
          <div className="flex gap-1 overflow-x-auto border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.28] p-1.5">
            <ComputerTab
              name="云电脑沙盒"
              selected={selectedComputerId === "sandbox"}
              onSelect={() => setSelectedComputerId("sandbox")}
            />
            {orderedInstances.map((inst) => (
              <ComputerTab
                key={inst.id}
                name={inst.label}
                selected={selectedComputerId === inst.id}
                onSelect={() => setSelectedComputerId(inst.id)}
              />
            ))}
          </div>

          {selectedComputerId === "sandbox" ? (
            <>
              <RuntimeCard
                icon={<Monitor size={16} />}
                name="云电脑沙盒"
                description="默认的云端 Blade Agent 沙盒运行环境"
                embedded
                selected={defaultRuntime === "sandbox"}
                currentAgent={defaultRuntime === "sandbox" ? "BladeAgent" : null}
                showSelectionIndicator={false}
                onSelect={() => setDefaultMutation.mutate("sandbox")}
              />
              <div className="relative ml-4 pl-4 before:absolute before:bottom-0 before:left-1 before:top-0 before:w-px before:bg-[hsl(var(--border))]">
                <RuntimeCard
                  icon={<Bot size={15} />}
                  name="BladeAgent"
                  description=""
                  version={platformVersion}
                  nested
                  selected={defaultRuntime === "sandbox"}
                  badge={null}
                  onSelect={() => setDefaultMutation.mutate("sandbox")}
                />
              </div>
            </>
          ) : null}

          {orderedInstances.filter((instance) => instance.id === selectedComputerId).map((inst) => {
          const daemonSelected = defaultRuntime === inst.id
          const selectedNativeRuntime = (inst.agent_runtimes ?? []).find(
            (runtime) => defaultRuntime === `native:${inst.id}:${runtime.id}`,
          )
          const selectedAgentName = daemonSelected
            ? "BladeAgent"
            : selectedNativeRuntime?.display_name || null
          const daemonIsSelected = Boolean(selectedAgentName)
          return (
            <div key={inst.id} className="space-y-0">
              <DaemonCard
                instance={inst}
                selected={daemonIsSelected}
                selectedAgentName={selectedAgentName}
                embedded
                onSelect={() => {
                  if (!inst.online) {
                    toast.error("该电脑当前离线")
                    return
                  }
                  setDefaultMutation.mutate(inst.id)
                }}
                onRefresh={() => void queryClient.invalidateQueries({ queryKey: ["daemon-list"] })}
                onOpenCli={() => openAgentCliSession(inst.id, getDefaultShellRuntime(inst.os))}
              />
              <div className="flex items-center justify-end border-t border-[hsl(var(--border))] px-4 py-1.5">
                <button
                  type="button"
                  onClick={() => detectAgentsMutation.mutate(inst.id)}
                  disabled={!inst.online || detectAgentsMutation.isPending}
                  className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))/0.08] disabled:cursor-not-allowed disabled:opacity-40"
                  title={inst.online ? "重新加载用户 shell 环境并检测智能体" : "电脑离线时无法检测"}
                >
                  {detectAgentsMutation.isPending ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <RefreshCw size={12} />
                  )}
                  检测智能体
                </button>
              </div>
              {inst.online ? <div className="relative ml-4 pl-4 before:absolute before:bottom-0 before:left-1 before:top-0 before:w-px before:bg-[hsl(var(--border))]">
                <AgentRuntimeCard
                  daemon={inst}
                  runtime={{
                    id: "blade-agent",
                    provider: "blade-agent",
                    protocol: "blade-agent",
                    display_name: "BladeAgent",
                    version: platformVersion,
                    status: "ready",
                  }}
                  selected={daemonSelected}
                  onSelect={() => {
                    if (!inst.online) {
                      toast.error("该电脑当前离线")
                      return
                    }
                    setDefaultMutation.mutate(inst.id)
                  }}
                />
                {(inst.agent_runtimes ?? []).map((runtime) => {
                  const runtimeKey = `native:${inst.id}:${runtime.id}`
                  return (
                    <AgentRuntimeCard
                      key={runtimeKey}
                      daemon={inst}
                      runtime={runtime}
                      selected={defaultRuntime === runtimeKey}
                      onSelect={() => {
                        if (!inst.online || runtime.status !== "ready") {
                          toast.error("该智能体当前不可用")
                          return
                        }
                        setDefaultMutation.mutate(runtimeKey)
                      }}
                      onOpenCli={() => openAgentCliSession(inst.id, runtime.id)}
                    />
                  )
                })}
              </div> : null}
            </div>
          )
          })}
        </div>
      )}

      {/* 底部：密钥 + 启动命令 + 下载 */}
      <div className="space-y-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
        <div className="text-xs font-medium text-[hsl(var(--foreground))]">添加电脑</div>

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

      {children}
    </div>
  )
}

/** Platform sandbox limits shown only from the administrator page. */
export function SandboxLimitsPanel() {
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
      正在加载电脑...
    </div>
  )
}

type UpgradeCheck = {
  current_version?: string | null
  outdated: boolean
  available: boolean
  busy: boolean
  busy_reason: string
  writable: boolean
  reason: string
}

/**
 * 「检测升级」。
 *
 * 分两步：先检测再升级，不做成一键。升级会重启连接程序、打断那台电脑上正在跑的
 * 命令和会话，用户有权先知道会付出什么代价再决定。
 *
 * 判断依据是二进制的 sha256 而不是版本号——dev 构建的版本号全是 "dev"，比不出来。
 * 所以文案是「与服务端版本不一致」而不是「有新版本」：哈希判断不了新旧，
 * 开发机上的连接程序完全可能比服务端还新。
 */
function DaemonUpgradeButton({
  instance,
  onDone,
}: {
  instance: DaemonInstance
  onDone: () => void
}) {
  const [check, setCheck] = useState<UpgradeCheck | null>(null)

  const checkMutation = useMutation({
    mutationFn: () =>
      apiFetch<UpgradeCheck>(`/api/daemon/instances/${instance.id}/upgrade`),
    onSuccess: (data) => setCheck(data),
    onError: (error: Error) => toast.error(error.message || "检测失败"),
  })

  const applyMutation = useMutation({
    mutationFn: (force: boolean) =>
      apiFetch<{ message?: string }>(`/api/daemon/instances/${instance.id}/upgrade`, {
        method: "POST",
        body: JSON.stringify({ force }),
      }),
    onSuccess: (data) => {
      toast.success(data.message || "已升级")
      setCheck(null)
      onDone()
    },
    onError: (error: Error) => toast.error(error.message || "升级失败"),
  })

  if (!instance.online) return null

  const pending = checkMutation.isPending || applyMutation.isPending

  if (!check) {
    return (
      <button
        type="button"
        disabled={pending}
        onClick={(event) => {
          event.stopPropagation()
          checkMutation.mutate()
        }}
        className="shrink-0 rounded border border-[hsl(var(--border))] px-1.5 py-px text-[10px] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))] disabled:opacity-50"
      >
        {checkMutation.isPending ? "检测中…" : "检测升级"}
      </button>
    )
  }

  if (!check.available || !check.outdated || !check.writable) {
    return (
      <span className="shrink-0 text-[10px]" title={check.reason}>
        {check.reason || "已是最新"}
      </span>
    )
  }

  return (
    <span className="flex shrink-0 items-center gap-1.5 text-[10px]">
      <span className="text-[hsl(var(--foreground))]">与服务端版本不一致</span>
      {check.busy ? (
        // 有活在跑时说清会打断什么，让用户自己决定要不要现在做
        <span className="text-[hsl(var(--destructive))]" title={check.busy_reason}>
          {check.busy_reason}
        </span>
      ) : null}
      <button
        type="button"
        disabled={pending}
        onClick={(event) => {
          event.stopPropagation()
          applyMutation.mutate(check.busy)
        }}
        className="rounded border border-[hsl(var(--border))] px-1.5 py-px transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))] disabled:opacity-50"
      >
        {applyMutation.isPending ? "升级中…" : check.busy ? "仍然升级" : "升级"}
      </button>
    </span>
  )
}

function DaemonCard({
  instance,
  selected,
  selectedAgentName,
  embedded = false,
  onSelect,
  onRefresh,
  onOpenCli,
}: {
  instance: DaemonInstance
  selected: boolean
  selectedAgentName: string | null
  embedded?: boolean
  onSelect: () => void
  onRefresh: () => void
  onOpenCli?: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [labelDraft, setLabelDraft] = useState(instance.label)

  const deleteMutation = useMutation({
    mutationFn: () =>
      apiFetch(`/api/daemon/instances/${instance.id}`, { method: "DELETE" }),
    onSuccess: () => {
      onRefresh()
      toast.success("电脑连接已删除")
    },
    onError: () => toast.error("删除失败，电脑可能仍在线"),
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
    // biome-ignore lint/a11y/useSemanticElements: 整行可点，行内还嵌了重命名输入框和操作按钮，外层用原生 button 会造成非法嵌套
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault()
          onSelect()
        }
      }}
      className={`${embedded
        ? "flex w-full items-center gap-3 px-4 py-3 text-left transition-colors"
        : "flex w-full items-center gap-3 rounded-xl border-2 px-4 py-2.5 text-left transition-colors"
      } ${
        selected
          ? embedded
            ? "bg-[hsl(var(--primary))/0.05]"
            : "border-[hsl(var(--primary))] bg-[hsl(var(--primary))/0.05]"
          : instance.online
            ? "border-[hsl(var(--border))] bg-[hsl(var(--card))] hover:border-[hsl(var(--primary))/0.4]"
            : "border-[hsl(var(--border))] bg-[hsl(var(--card))] opacity-60"
      }`}
    >
      <div
        className={`shrink-0 rounded-lg p-1.5 ${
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
          {selectedAgentName ? (
            <span className="rounded bg-[hsl(var(--primary))/0.1] px-1.5 py-0.5 text-[10px] font-medium text-[hsl(var(--primary))]">
              智能体：{selectedAgentName}
            </span>
          ) : null}
        </div>
        <div className="mt-0.5 flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
          <span className="truncate">
            {instance.workspace || instance.hostname || ""}
          </span>
          <span className="shrink-0 font-mono text-[10px] opacity-50">{instance.machine_id}</span>
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-3 text-[11px] text-[hsl(var(--muted-foreground))]">
          <span className="shrink-0">连接程序版本：{instance.daemon_version || "legacy"}</span>
          <DaemonUpgradeButton instance={instance} onDone={onRefresh} />
          {instance.blade_home ? <span className="min-w-0 truncate">目录：{instance.blade_home}</span> : null}
        </div>
      </div>
      {onOpenCli ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            onOpenCli()
          }}
          disabled={!instance.online}
          className="shrink-0 rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--primary))/0.1] hover:text-[hsl(var(--primary))] disabled:cursor-not-allowed disabled:opacity-35"
          title={instance.online ? "打开终端" : "电脑离线，无法打开终端"}
          aria-label={instance.online ? `打开 ${instance.label} 终端` : `${instance.label} 终端不可用`}
        >
          <Terminal size={15} />
        </button>
      ) : null}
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
    </div>
  )
}

function AvailabilityBadge({
  available,
  loading = false,
  children,
  className = "",
}: {
  available: boolean
  loading?: boolean
  children: React.ReactNode
  className?: string
}) {
  const Icon = loading ? Loader2 : available ? CircleCheck : CircleX
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
        loading
          ? "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]"
          : available
          ? "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
          : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]"
      } ${className}`}
    >
      <Icon size={11} className={loading ? "animate-spin" : undefined} />
      {loading ? "加载中" : children}
    </span>
  )
}

function ComputerTab({
  name,
  selected,
  onSelect,
}: {
  name: string
  selected: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`flex min-w-0 flex-1 items-center gap-2 rounded-md border px-3 py-2 text-left text-xs transition-colors ${
        selected
          ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary))] font-semibold text-[hsl(var(--primary-foreground))] shadow-sm"
          : "border-transparent text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--card))/0.7] hover:text-[hsl(var(--foreground))]"
      }`}
    >
      <Monitor size={14} className="shrink-0" />
      <span className="truncate">{name}</span>
    </button>
  )
}

function RuntimeCard({
  icon,
  name,
  description,
  version,
  selected,
  currentAgent,
  badge = "默认",
  nested = false,
  embedded = false,
  showSelectionIndicator = true,
  onSelect,
}: {
  icon: React.ReactNode
  name: string
  description: string
  version?: string
  selected: boolean
  currentAgent?: string | null
  badge?: string | null
  nested?: boolean
  embedded?: boolean
  showSelectionIndicator?: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`${
        nested
          ? "relative flex w-full items-center gap-3 rounded-none border-0 px-3 py-1.5 text-left transition-colors before:absolute before:-left-3 before:top-1/2 before:h-px before:w-3 before:bg-[hsl(var(--border))]"
          : embedded
            ? "flex w-full items-center gap-3 px-4 py-3 text-left transition-colors"
            : "flex w-full items-center gap-3 rounded-xl border-2 px-4 py-2.5 text-left transition-colors"
      } ${
        selected
          ? nested
            ? "bg-[hsl(var(--primary))/0.05] before:bg-[hsl(var(--primary))]"
            : embedded
              ? "bg-[hsl(var(--primary))/0.05]"
              : "border-[hsl(var(--primary))] bg-[hsl(var(--primary))/0.05]"
          : nested
            ? "bg-[hsl(var(--muted))/0.22] hover:bg-[hsl(var(--primary))/0.03]"
            : "border-[hsl(var(--border))] bg-[hsl(var(--card))] hover:border-[hsl(var(--primary))/0.4]"
      }`}
    >
      <div
        className={`shrink-0 rounded-lg p-1.5 ${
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
          {version ? (
            <span className="min-w-0 truncate text-[11px] text-[hsl(var(--muted-foreground))]">
              {version}
            </span>
          ) : null}
          {badge ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-[hsl(var(--swf-success-soft))] px-1.5 py-0.5 text-[10px] font-medium text-[hsl(var(--swf-success))]">
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-[hsl(var(--swf-success))]" />
              {badge}
            </span>
          ) : null}
          {currentAgent ? (
            <span className="rounded bg-[hsl(var(--primary))/0.1] px-1.5 py-0.5 text-[10px] font-medium text-[hsl(var(--primary))]">
              当前：{currentAgent}
            </span>
          ) : null}
        </div>
        {description ? (
          <div className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">{description}</div>
        ) : null}
      </div>
      {showSelectionIndicator ? (
        <div
          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${
            selected
              ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary))]"
              : "border-[hsl(var(--border))]"
          }`}
        >
          {selected ? <Check size={12} className="text-[hsl(var(--primary-foreground))]" /> : null}
        </div>
      ) : null}
    </button>
  )
}

function openAgentCliSession(daemonId: string, runtimeId: string) {
  const path = `/agent-cli/${encodeURIComponent(daemonId)}`
  const windowName = `blade-cli-${daemonId}`
  let target = agentCliWindows.get(daemonId)
  if (!target || target.closed) {
    target = window.open(path, windowName) || undefined
    if (target) {
      agentCliWindows.set(daemonId, target)
    }
  } else {
    target.focus()
  }
  if (!target) {
    window.location.href = `${path}?runtime_id=${encodeURIComponent(runtimeId)}`
    return
  }
  const message = { type: "blade-agent-cli:open-runtime", daemonId, runtimeId }
  for (const delay of [80, 200, 500, 1000]) {
    window.setTimeout(() => target?.postMessage(message, window.location.origin), delay)
  }
}

function getDefaultShellRuntime(os: string | null | undefined) {
  return /^windows/i.test(os?.trim() || "") ? "powershell" : "bash"
}

function AgentRuntimeCard({
  daemon,
  runtime,
  selected,
  onSelect,
  onOpenCli,
}: {
  daemon?: DaemonInstance
  runtime: AgentRuntime
  selected: boolean
  onSelect: () => void
  onOpenCli?: () => void
}) {
  const unavailable = Boolean(daemon && !daemon.online) || runtime.status !== "ready"
  const cliUnavailable = unavailable || !onOpenCli
  return (
    <div
      className={`relative flex w-full items-center gap-2 rounded-none border-0 py-1.5 pl-3 pr-2 text-left transition-colors before:absolute before:-left-3 before:top-1/2 before:h-px before:w-3 before:bg-[hsl(var(--border))] ${
        selected
          ? "bg-[hsl(var(--primary))/0.05] before:bg-[hsl(var(--primary))]"
          : unavailable
            ? "bg-[hsl(var(--muted))/0.22] opacity-50"
            : "bg-[hsl(var(--muted))/0.22] hover:bg-[hsl(var(--primary))/0.03]"
      }`}
    >
      <button
        type="button"
        onClick={onSelect}
        disabled={unavailable}
        className="flex min-w-0 items-center gap-3 text-left disabled:cursor-not-allowed"
      >
        <div
          className={`shrink-0 rounded-lg p-1.5 ${
            selected
              ? "bg-[hsl(var(--primary))/0.1] text-[hsl(var(--primary))]"
              : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]"
          }`}
        >
          <Bot size={15} />
        </div>
      </button>
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <button
          type="button"
          onClick={onSelect}
          disabled={unavailable}
          className="truncate text-sm font-medium text-[hsl(var(--foreground))] disabled:cursor-not-allowed"
        >
          {runtime.display_name || runtime.provider}
        </button>
        {runtime.version ? (
          <span className="min-w-0 truncate text-[11px] text-[hsl(var(--muted-foreground))]">
            {runtime.version}
          </span>
        ) : null}
        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
          runtime.status === "ready"
            ? "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
            : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]"
        }`}>
          {runtime.status === "ready" ? "可用" : "不可用"}
        </span>
        {onOpenCli ? (
          <button
            type="button"
            onClick={onOpenCli}
            disabled={cliUnavailable}
            aria-label={`打开 ${runtime.display_name || runtime.provider} 的 CLI 会话`}
            title={cliUnavailable ? "该智能体当前不可用" : "打开 CLI 会话"}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Terminal size={14} />
          </button>
        ) : null}
      </div>
      <button
        type="button"
        onClick={onSelect}
        disabled={unavailable}
        aria-label={`选择 ${runtime.display_name || runtime.provider}`}
        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 disabled:cursor-not-allowed ${
          selected
            ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary))]"
            : "border-[hsl(var(--border))]"
        }`}
      >
        {selected ? <Check size={12} className="text-[hsl(var(--primary-foreground))]" /> : null}
      </button>
    </div>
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
    ? `$dir = Join-Path $HOME '.local\\bin'; New-Item -ItemType Directory -Force $dir | Out-Null; $tmp = Join-Path $dir '${binaryName}.tmp'; Invoke-WebRequest -Uri '${downloadUrl}' -OutFile $tmp; Move-Item -Force $tmp (Join-Path $dir '${binaryName}'); $userPath = [Environment]::GetEnvironmentVariable('Path', 'User'); if (-not (($userPath -split ';') -contains $dir)) { [Environment]::SetEnvironmentVariable('Path', (($dir, $userPath) -join ';'), 'User') }; $env:Path = \"$dir;$env:Path\"`
    : `mkdir -p "$HOME/.local/bin" && curl -L ${downloadUrl} -o "$HOME/.local/bin/${binaryName}.tmp" && chmod +x "$HOME/.local/bin/${binaryName}.tmp" && mv -f "$HOME/.local/bin/${binaryName}.tmp" "$HOME/.local/bin/${binaryName}"`
  const runCmd = os === "Windows"
    ? `blade.exe daemon connect --backend ${serverOrigin} --key ${key} -d`
    : `blade daemon connect --backend ${serverOrigin} --key ${key} -d`

  switch (os) {
    case "macOS":
      return {
        setup: [
          "# 下载blade运行时",
          downloadCmd,
          "# 解除macOS隔离",
          "xattr -d com.apple.quarantine \"$HOME/.local/bin/blade.tmp\" 2>/dev/null || true",
          "# 添加执行权限",
          "chmod +x \"$HOME/.local/bin/blade.tmp\"",
          "mv -f \"$HOME/.local/bin/blade.tmp\" \"$HOME/.local/bin/blade\"",
          "# 加入用户 PATH",
          "grep -qxF 'export PATH=\"$HOME/.local/bin:$PATH\"' \"$HOME/.profile\" 2>/dev/null || echo 'export PATH=\"$HOME/.local/bin:$PATH\"' >> \"$HOME/.profile\"",
          "export PATH=\"$HOME/.local/bin:$PATH\"",
        ],
        run: runCmd,
      }
    case "Linux":
      return {
        setup: [
          "# 下载blade运行时",
          downloadCmd,
          "# 添加执行权限",
          "chmod +x \"$HOME/.local/bin/blade.tmp\"",
          "mv -f \"$HOME/.local/bin/blade.tmp\" \"$HOME/.local/bin/blade\"",
          "# 加入用户 PATH",
          "grep -qxF 'export PATH=\"$HOME/.local/bin:$PATH\"' \"$HOME/.profile\" 2>/dev/null || echo 'export PATH=\"$HOME/.local/bin:$PATH\"' >> \"$HOME/.profile\"",
          "export PATH=\"$HOME/.local/bin:$PATH\"",
        ],
        run: runCmd,
      }
    case "Windows":
      return {
        setup: [
          "# 下载并加入用户 PATH",
          downloadCmd,
        ],
        run: runCmd,
      }
  }
}

type InstallMethod = "curl" | "wget" | "manual"

function installScriptUrl(serverOrigin: string, platform: string, fetch: "curl" | "wget") {
  return `${serverOrigin}/api/daemon/install-script/${platform}?fetch=${fetch}`
}

function onlineInstallCommand(
  os: OsTab,
  serverOrigin: string,
  key: string,
  platform: string,
  fetch: "curl" | "wget",
) {
  const url = installScriptUrl(serverOrigin, platform, fetch)
  if (os === "Windows") {
    const source = fetch === "curl"
      ? `(curl.exe -fsSL '${url}')`
      : `(Invoke-WebRequest -UseBasicParsing '${url}').Content`
    return `powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create(${source})) -Backend '${serverOrigin}' -Key '${key}'"`
  }
  const downloader = fetch === "curl" ? "curl -fsSL" : "wget -qO-"
  return `${downloader} '${url}' | sh -s -- '${serverOrigin}' '${key}'`
}

function InstallCommandTabs({
  os,
  serverOrigin,
  daemonKey,
  platform,
  manual,
}: {
  os: OsTab
  serverOrigin: string
  daemonKey: string
  platform: string
  manual: string
}) {
  const [method, setMethod] = useState<InstallMethod>("curl")
  const content = method === "manual"
    ? manual
    : onlineInstallCommand(os, serverOrigin, daemonKey, platform, method)
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    await navigator.clipboard.writeText(content)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1">
        {(["curl", "wget", "manual"] as InstallMethod[]).map((item) => (
          <button
            key={item}
            type="button"
            onClick={() => setMethod(item)}
            className={`rounded-md px-2 py-1 text-[11px] ${method === item
              ? "bg-[hsl(var(--primary))] font-medium text-[hsl(var(--primary-foreground))]"
              : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
            }`}
          >
            {item === "manual" ? "手动执行" : `via ${item}`}
          </button>
        ))}
      </div>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1 whitespace-pre-wrap break-all rounded-lg bg-[hsl(var(--muted))] px-3 py-2 font-mono text-[11px] leading-5 text-[hsl(var(--foreground))]">
          {content}
        </div>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          {copied ? "已复制" : "复制"}
        </button>
      </div>
    </div>
  )
}


function PlatformInstructions({ serverOrigin, daemonKey }: { serverOrigin: string; daemonKey: string }) {
  const currentOs = detectPlatform().startsWith("darwin") ? "macOS"
    : detectPlatform().startsWith("windows") ? "Windows" : "Linux"
  const currentPlatform = platformForOs(currentOs)

  const { setup, run } = getInstructions(currentOs, serverOrigin, daemonKey)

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
            下载电脑连接程序
          </a>
        </div>
      </div>
      <InstallCommandTabs
        os={currentOs}
        serverOrigin={serverOrigin}
        daemonKey={daemonKey}
        platform={currentPlatform}
        manual={[...setup, "# 启动", run].join("\n")}
      />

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

  const targetPlatformKey = `${selectedOs === "macOS" ? "darwin" : selectedOs === "Windows" ? "windows" : "linux"}-${selectedArch}`
  const { setup, run } = getInstructions(selectedOs, serverOrigin, daemonKey, selectedArch)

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
              下载电脑连接程序
            </a>
          </div>
          <InstallCommandTabs
            os={selectedOs}
            serverOrigin={serverOrigin}
            daemonKey={daemonKey}
            platform={targetPlatformKey}
            manual={[...setup, "# 启动", run].join("\n")}
          />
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
