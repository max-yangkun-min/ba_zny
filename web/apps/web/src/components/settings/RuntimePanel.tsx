import { apiFetch, userPreferencesApi } from "@/agent"
import { copyToClipboard } from "@/lib/utils"
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type { ReactNode } from "react"
import {
  Check,
  ChevronsUpDown,
  CircleCheck,
  CircleX,
  Copy,
  Download,
  Bot,
  HelpCircle,
  Loader2,
  Monitor,
  Pencil,
  RefreshCw,
  Terminal,
  Trash2,
} from "lucide-react"
import { Fragment, useEffect, useState } from "react"
import { toast } from "sonner"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@blade-hq/ui/composites/tooltip"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"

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
  max_active_sessions_per_user: number
  persistent_mem_limit: string
  persistent_storage_size: string
  temp_mem_limit: string
  temp_storage_size: string
  cpu_limit_max_cores: number
  pids_limit: number
}

interface SandboxLimitsResponse extends SandboxLimits {
  // IO is configured by host operators; saving this form must not overwrite it.
  io_limits?: unknown
  cpu_cores_range: [number, number]
  pids_range: [number, number]
}

const agentCliWindows = new Map<string, Window>()

/**
 * 账号电脑清单：首页与对话详情的连接器菜单复用这同一份 react-query 缓存，
 * key 由那边定义，这里只负责在设备集合/在线状态变化后让它失效。
 */
const ACCOUNT_COMPUTERS_QUERY_KEY = ["account-computers"]

/**
 * 设备变更后统一失效电脑相关缓存：设置里的「设备与连接」列表，以及账号电脑清单。
 * 后者不失效的话，用户连接/移除电脑后要刷新页面才能在各处菜单看到变化。
 */
function invalidateComputerCaches(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: ["daemon-list"] })
  void queryClient.invalidateQueries({ queryKey: ACCOUNT_COMPUTERS_QUERY_KEY })
}

export function RuntimePanel({ children }: { children?: ReactNode }) {
  const queryClient = useQueryClient()
  // 内置 Web 固定连本站后端：设备命令和下载链接都用当前站点来源，避免 API 已经
  // 同源、提示用户复制的命令却还指着旧地址。
  const serverOrigin = window.location.origin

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

  const sandboxVersionQuery = useQuery({
    queryKey: ["computer-upgrade-status"],
    queryFn: () => userPreferencesApi.getComputerUpgradeStatus(),
  })
  const sandboxVersionLabel = sandboxVersionQuery.isError
    ? "沙盒版本：暂不可用"
    : sandboxVersionQuery.data?.current_version
      ? `沙盒版本：${sandboxVersionQuery.data.current_version}`
      : sandboxVersionQuery.isPending
        ? "沙盒版本：查询中…"
        : sandboxVersionQuery.data?.reason === "no_container"
          ? "沙盒版本：尚未创建"
          : "沙盒版本：暂不可用"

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
      invalidateComputerCaches(queryClient)
      void copyToClipboard(data.key).then((copied) => {
        toast[copied ? "success" : "error"](copied ? "密钥已生成并复制到剪贴板" : "密钥已生成，请手动复制")
      })
    },
  })

  const revokeKeyMutation = useMutation({
    mutationFn: () => apiFetch("/api/daemon/key", { method: "DELETE" }),
    onSuccess: () => {
      invalidateComputerCaches(queryClient)
      toast.success("密钥已作废，所有已连接电脑将断开")
    },
  })

  const detectAgentsMutation = useMutation({
    mutationFn: (daemonId: string) =>
      apiFetch(`/api/daemon/instances/${daemonId}/runtime-inventory`, { method: "POST" }),
    onSuccess: () => {
      invalidateComputerCaches(queryClient)
      toast.success("智能体检测完成")
    },
    onError: (error: Error) => toast.error(error.message || "智能体检测失败"),
  })


  return (
    <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
      <div className="relative rounded-xl border-2 border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-3">
        <div className="text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]">
          当前默认电脑及运行
        </div>
        {/* 电脑和智能体的切换入口。绝对定位浮在卡片右上角：平时几乎看不见，
            也不占布局宽度，不会把上面那行标题挤出截断。 */}
        <DefaultRuntimePicker
          instances={orderedInstances}
          platformVersion={platformVersion}
          value={typeof defaultRuntime === "string" ? defaultRuntime : ""}
          onChange={(value) => setDefaultMutation.mutate(value)}
          onDetectAgents={(daemonId) => detectAgentsMutation.mutate(daemonId)}
          detectingDaemonId={
            detectAgentsMutation.isPending ? detectAgentsMutation.variables ?? null : null
          }
        />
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
                ? `设备签名:${currentDaemon.machine_id}`
                : currentComputerDescription}
            </div>
            {defaultRuntime === "sandbox" ? (
              <div className="mt-0.5 text-[11px] text-[hsl(var(--muted-foreground))]">
                {sandboxVersionLabel}
              </div>
            ) : null}
            {currentDaemonVersion ? (
              <div className="mt-0.5 flex min-w-0 items-center gap-3 text-[11px] text-[hsl(var(--muted-foreground))]">
                <span className="shrink-0">连接程序版本：{currentDaemonVersion}</span>
                {currentDaemon?.blade_home ? (
                  <span className="flex min-w-0 items-center gap-1">
                    <span className="min-w-0 truncate" title={currentDaemon.blade_home}>
                      目录：{currentDaemon.blade_home}
                    </span>
                    <BladeHomeHint />
                  </span>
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
          {currentDaemon && currentNativeRuntime ? (
            <button
              type="button"
              onClick={() => openAgentCliSession(currentDaemon.id, currentNativeRuntime.id)}
              disabled={!currentAgentAvailable}
              title={currentAgentAvailable ? "打开 CLI 会话" : "该智能体当前不可用"}
              aria-label={`打开 ${currentAgentName} 的 CLI 会话`}
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Terminal size={13} />
            </button>
          ) : null}
        </div>
        </>
        )}
      </div>

      {/* 我的电脑 */}
      <div className="text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]">
        我的电脑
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
            <SandboxCard
              description="默认的云端 Blade Agent 沙盒运行环境"
              versionLabel={sandboxVersionLabel}
              selected={defaultRuntime === "sandbox"}
              currentAgent={defaultRuntime === "sandbox" ? "BladeAgent" : null}
            />
          ) : null}

          {orderedInstances.filter((instance) => instance.id === selectedComputerId).map((inst) => {
          const selectedNativeRuntime = (inst.agent_runtimes ?? []).find(
            (runtime) => defaultRuntime === `native:${inst.id}:${runtime.id}`,
          )
          const selectedAgentName = defaultRuntime === inst.id
            ? "BladeAgent"
            : selectedNativeRuntime?.display_name || null
          const daemonIsSelected = Boolean(selectedAgentName)
          return (
            <DaemonCard
              key={inst.id}
              instance={inst}
              selected={daemonIsSelected}
              selectedAgentName={selectedAgentName}
              embedded
              // 点电脑卡片只是展开它，**不改运行时**。切换默认电脑和智能体、
              // 检测智能体都只在上面那张卡片右上角的入口里做——点一下就把默认
              // 运行时换掉太容易误触，查看和切换是两件事。
              onRefresh={() => invalidateComputerCaches(queryClient)}
              onOpenCli={() => openAgentCliSession(inst.id, getDefaultShellRuntime(inst.os))}
              onOpenRoam={supportsRoam(inst.os) ? () => openRoam(inst.id) : undefined}
            />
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
            <code
              className="block rounded px-2 py-1 font-mono text-xs"
              style={CODE_BLOCK_STYLE}
            >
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
      const { cpu_cores_range: _c, pids_range: _p, io_limits: _io, ...values } = limitsQuery.data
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
      const { cpu_cores_range: _c, pids_range: _p, io_limits: _io, ...values } = data
      setDraft(values)
      void queryClient.invalidateQueries({ queryKey: ["sandbox-limits"] })
      toast.success("已保存，会话上限对后续启动立即生效")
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
          <div className="text-xs font-medium text-[hsl(var(--foreground))]">会话与运行资源限制</div>
          <span className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
            仅管理员可见
          </span>
        </div>
        <div className="mt-1 text-[11px] leading-4 text-[hsl(var(--muted-foreground))]">
          设置每位用户可同时执行的会话数量，以及单个沙盒的资源上限，避免个别任务占满机器。
        </div>
      </div>

      {limitsQuery.isLoading || draft === null ? (
        <InlineLoading label="加载资源限制" />
      ) : (
        <>
          <LimitField
            label="每用户同时执行的会话上限"
            hint="只计算正在执行的会话，等待回答或确认不计入；调低上限不会停止已有任务"
            value={String(draft.max_active_sessions_per_user)}
            onChange={(v) => update({ max_active_sessions_per_user: Number(v) || 0 })}
            placeholder="16"
            type="number"
          />
          <div className="grid grid-cols-2 gap-3">
            <LimitField
              label="常驻沙盒内存上限"
              hint="用户电脑，跨会话保留"
              value={draft.persistent_mem_limit}
              onChange={(v) => update({ persistent_mem_limit: v })}
              placeholder="8g"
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

type CliSessionSummary = { session_id: string; done: boolean }
type CliSessionList = { sessions: CliSessionSummary[] }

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
  const serverVersionQuery = useQuery({
    queryKey: ["platform-version", "daemon-upgrade"],
    queryFn: () => apiFetch<{ version: string; commit?: string }>("/api/daemon/install-script/version"),
    staleTime: 5 * 60 * 1000,
  })
  const serverVersion = serverVersionQuery.data
  const serverVersionLabel = serverVersion?.version === "dev" && serverVersion.commit
    ? `dev (${serverVersion.commit})`
    : (serverVersion?.version || "development")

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

  const closeTerminalsMutation = useMutation({
    mutationFn: async () => {
      const data = await apiFetch<CliSessionList>(
        `/api/daemon/instances/${encodeURIComponent(instance.id)}/cli-sessions`,
      )
      const active = (data.sessions || []).filter((session) => !session.done)
      await Promise.all(active.map((session) => apiFetch(
        `/api/daemon/instances/${encodeURIComponent(instance.id)}/cli-sessions/${encodeURIComponent(session.session_id)}`,
        { method: "DELETE" },
      )))
    },
    onSuccess: async () => {
      toast.success("已关闭终端会话")
      await checkMutation.mutateAsync()
    },
    onError: (error: Error) => toast.error(error.message || "关闭终端失败"),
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

  const hasTerminalBusy = check.busy_reason.includes("终端会话")
  return (
    <span className="flex shrink-0 flex-col items-start gap-1.5 text-[10px]">
      <span className="flex items-center gap-1.5">
        <span className="text-[hsl(var(--foreground))]">服务端提供可用版本 {serverVersionLabel}</span>
        <button
        type="button"
        disabled={pending || closeTerminalsMutation.isPending}
        onClick={(event) => {
          event.stopPropagation()
          applyMutation.mutate(check.busy)
        }}
          className="rounded border border-[hsl(var(--border))] px-1.5 py-px transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))] disabled:opacity-50"
      >
        {applyMutation.isPending ? "升级中…" : check.busy ? `仍然升级到 ${serverVersionLabel}` : `升级到 ${serverVersionLabel}`}
        </button>
      </span>
      {check.busy ? (
        <span className="flex items-center gap-2 rounded border border-[hsl(var(--destructive))/0.35] bg-[hsl(var(--destructive))/0.06] px-2 py-1 text-[hsl(var(--destructive))]">
          <span>{check.busy_reason}</span>
          {hasTerminalBusy ? (
            <span className="flex shrink-0 items-center gap-1.5">
              <a
                href={`/agent-cli/${encodeURIComponent(instance.id)}`}
                target="_blank"
                rel="noreferrer"
                onClick={(event) => event.stopPropagation()}
                className="rounded border border-current px-1.5 py-px font-medium hover:bg-[hsl(var(--destructive))/0.1]"
              >
                去终端页面
              </a>
              <button type="button" disabled={closeTerminalsMutation.isPending} onClick={(event) => { event.stopPropagation(); closeTerminalsMutation.mutate() }} className="rounded border border-current px-1.5 py-px font-medium hover:bg-[hsl(var(--destructive))/0.1] disabled:opacity-50">
                {closeTerminalsMutation.isPending ? "关闭中…" : "关闭终端"}
              </button>
            </span>
          ) : null}
          {check.busy_reason.includes("智能体会话") ? (
            <a
              href="/sessions"
              target="_blank"
              rel="noreferrer"
              onClick={(event) => event.stopPropagation()}
              className="shrink-0 rounded border border-current px-1.5 py-px font-medium hover:bg-[hsl(var(--destructive))/0.1]"
            >
              去会话目录
            </a>
          ) : null}
        </span>
      ) : null}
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
  onOpenRoam,
}: {
  instance: DaemonInstance
  selected: boolean
  selectedAgentName: string | null
  embedded?: boolean
  /** 不传就是纯展示：卡片不可点，运行时由下方的运行时卡片选。 */
  onSelect?: () => void
  onRefresh: () => void
  onOpenCli?: () => void
  onOpenRoam?: () => void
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

  // 不可点时不要挂 role="button" / tabIndex：那会让读屏软件报出一个按不动的按钮。
  const clickable = Boolean(onSelect)

  return (
    // 用 div 而不是原生 button：行内嵌了重命名输入框和操作按钮，
    // 套在 button 里是非法嵌套。
    <div
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (!onSelect) return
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
          {/* 这里是这台电脑在后端的记录号（dmi_ 开头），排查问题时和日志、
              /api/daemon/instances 对得上。整机指纹放右下角的「设备签名」。 */}
          <span className="shrink-0 font-mono text-[10px] opacity-50">{instance.id}</span>
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-3 text-[11px] text-[hsl(var(--muted-foreground))]">
          <span className="shrink-0">连接程序版本：{(instance.daemon_version || "legacy").replace(/\s*\(built\s+[^)]*\)/i, "")}</span>
          <DaemonUpgradeButton instance={instance} onDone={onRefresh} />
        </div>
        {instance.blade_home ? (
          <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] text-[hsl(var(--muted-foreground))]">
              <span className="min-w-0 truncate" title={instance.blade_home}>
                目录：{instance.blade_home}
              </span>
              <BladeHomeHint />
          </div>
        ) : null}
        {/* 设备签名单独占一行：它是整机指纹，长度接近一个 UUID，
            跟别的信息挤在同一行只会把那些信息压成截断。 */}
        <div className="mt-0.5 flex min-w-0">
          <span
            className="truncate font-mono text-[10px] text-[hsl(var(--muted-foreground))] opacity-50"
            title={`设备签名:${instance.machine_id}`}
          >
            设备签名:{instance.machine_id}
          </span>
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
      {onOpenRoam ? (
        <button type="button" onClick={(event) => { event.stopPropagation(); onOpenRoam() }} disabled={!instance.online}
          className="shrink-0 rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--primary))/0.1] hover:text-[hsl(var(--primary))] disabled:cursor-not-allowed disabled:opacity-35"
          title={instance.online ? "打开 Roam" : "电脑离线，无法打开 Roam"} aria-label="打开 Roam">
          <img src="/images/roam-logo.svg" alt="Roam" className="h-[15px] w-[15px]" />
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

/**
 * 「目录」旁边那个问号。两张卡片共用：同一个字段的解释只写一份，
 * 不会改了一处漏另一处。
 */
function BladeHomeHint() {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <HelpCircle
            size={12}
            className="shrink-0 cursor-help text-[hsl(var(--muted-foreground))]"
          />
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-xs text-xs">
          连接程序启动的pid,日志,临时文件存放位置
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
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

/**
 * 云沙盒那一栏的详情卡片，纯展示。
 *
 * 原来点它就把默认运行时切成沙盒——现在切换只在上面那张卡片右上角的入口里做，
 * 这里再留一个点了就改默认的卡片，用户只是想看看沙盒长什么样就把默认换掉了。
 * `nested` / `version` / 选中圈这些分支跟着智能体卡片一起没了调用方，一并删掉，
 * 免得留着一堆没人用的形态等下一个人照着抄。
 */
function SandboxCard({
  selected,
  currentAgent,
  description,
  versionLabel,
}: {
  selected: boolean
  currentAgent: string | null
  description: string
  versionLabel: string
}) {
  return (
    <div
      className={`flex w-full items-center gap-3 px-4 py-3 text-left ${
        selected ? "bg-[hsl(var(--primary))/0.05]" : ""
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
          <span className="text-sm font-medium text-[hsl(var(--foreground))]">云电脑沙盒</span>
          <span className="inline-flex items-center gap-1 rounded-full bg-[hsl(var(--swf-success-soft))] px-1.5 py-0.5 text-[10px] font-medium text-[hsl(var(--swf-success))]">
            <span className="inline-block h-1.5 w-1.5 rounded-full bg-[hsl(var(--swf-success))]" />
            默认
          </span>
          {currentAgent ? (
            <span className="rounded bg-[hsl(var(--primary))/0.1] px-1.5 py-0.5 text-[10px] font-medium text-[hsl(var(--primary))]">
              当前：{currentAgent}
            </span>
          ) : null}
        </div>
        <div className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">{description}</div>
        <div className="mt-0.5 text-[11px] text-[hsl(var(--muted-foreground))]">{versionLabel}</div>
      </div>
    </div>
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

function openRoam(daemonId: string) {
  window.open(`/roam/${encodeURIComponent(daemonId)}`, `blade-roam-${daemonId}`)
}

function getDefaultShellRuntime(os: string | null | undefined) {
  return isWindows(os) ? "powershell" : "bash"
}

function isWindows(os: string | null | undefined) {
  return /^windows/i.test(os?.trim() || "")
}

// Roam 的安装、启动和状态探测都是 POSIX shell 命令，在 Windows 电脑上跑的是
// PowerShell，三个操作都会失败。做出来之前不在界面上给入口，别让用户点了才发现。
function supportsRoam(os: string | null | undefined) {
  return !isWindows(os)
}

/**
 * 「当前默认电脑及运行」卡片右上角的切换入口。
 *
 * 电脑和智能体是一次选择的两个层级：选中的是「哪台电脑上的哪个智能体」，
 * 所以放同一个菜单里，用电脑名分组，选项直接是可用的智能体。这也是为什么
 * 下方的电脑列表不再重复列一遍智能体——同一件事只在一个地方做。
 *
 * 「检测智能体」也在这里，按电脑一台一条：检测的结果就是这张列表本身，
 * 放在别处等于让用户先去另一个地方刷新、再回来选。
 *
 * 按钮刻意做得很轻：绝对定位在卡片角上，平时半透明，悬停、聚焦或菜单展开时才实。
 */
function DefaultRuntimePicker({
  instances,
  platformVersion,
  value,
  onChange,
  onDetectAgents,
  detectingDaemonId,
}: {
  instances: DaemonInstance[]
  platformVersion: string
  value: string
  onChange: (value: string) => void
  onDetectAgents: (daemonId: string) => void
  detectingDaemonId: string | null
}) {
  // This menu lives inside the settings Dialog. Keeping it non-modal prevents
  // Radix from aria-hiding the Dialog content while the portaled menu owns focus.
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title="切换电脑和智能体"
          aria-label="切换电脑和智能体"
          className="absolute right-1.5 top-1.5 rounded-md p-1 text-[hsl(var(--muted-foreground))] opacity-25 transition-opacity hover:bg-[hsl(var(--accent))] hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
        >
          <ChevronsUpDown size={12} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          <DropdownMenuLabel className="flex items-center gap-1.5">
            <Monitor size={12} className="shrink-0" />
            <span className="truncate">云电脑沙盒</span>
          </DropdownMenuLabel>
          <DropdownMenuRadioItem value="sandbox">
            <Bot size={14} className="shrink-0" />
            <span className="truncate">BladeAgent</span>
            <span className="ml-auto shrink-0 truncate text-[10px] text-[hsl(var(--muted-foreground))]">
              {platformVersion}
            </span>
          </DropdownMenuRadioItem>
          {instances.map((instance) => (
            <Fragment key={instance.id}>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="flex items-center gap-1.5">
                <Monitor size={12} className="shrink-0" />
                <span className="truncate">{instance.label}</span>
                {!instance.online ? (
                  <span className="ml-auto shrink-0 text-[10px]">离线</span>
                ) : null}
              </DropdownMenuLabel>
              <DropdownMenuRadioItem value={instance.id} disabled={!instance.online}>
                <Bot size={14} className="shrink-0" />
                <span className="truncate">BladeAgent</span>
                <span className="ml-auto shrink-0 truncate text-[10px] text-[hsl(var(--muted-foreground))]">
                  {platformVersion}
                </span>
              </DropdownMenuRadioItem>
              {(instance.agent_runtimes ?? []).map((runtime) => (
                <DropdownMenuRadioItem
                  key={`native:${instance.id}:${runtime.id}`}
                  value={`native:${instance.id}:${runtime.id}`}
                  disabled={!instance.online || runtime.status !== "ready"}
                >
                  <Bot size={14} className="shrink-0" />
                  <span className="truncate">{runtime.display_name || runtime.provider}</span>
                  <span className="ml-auto shrink-0 truncate text-[10px] text-[hsl(var(--muted-foreground))]">
                    {runtime.status === "ready" ? runtime.version || "" : "不可用"}
                  </span>
                </DropdownMenuRadioItem>
              ))}
              <DropdownMenuItem
                disabled={!instance.online || detectingDaemonId !== null}
                // preventDefault 让菜单留在原地：检测完这一组就地多出几条，
                // 关掉再打开一次才看得见结果的话，这个按钮就白放在这里了。
                onSelect={(event) => {
                  event.preventDefault()
                  onDetectAgents(instance.id)
                }}
                title={instance.online ? "重新加载用户 shell 环境并检测智能体" : "电脑离线时无法检测"}
                className="text-xs text-[hsl(var(--muted-foreground))]"
              >
                {detectingDaemonId === instance.id ? (
                  <Loader2 size={13} className="shrink-0 animate-spin" />
                ) : (
                  <RefreshCw size={13} className="shrink-0" />
                )}
                检测智能体
              </DropdownMenuItem>
            </Fragment>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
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
  // Windows 不允许写正在运行的 exe：重装时直接覆盖会报「文件被另一个程序占用」。
  // 先下到 .new，把正在跑的那个改名挪到 .old（改名允许，进程照跑），再把 .new 移到位。
  // 服务端的一键安装脚本（routes/daemon.py 的 install_script）和 blade 自升级的
  // upgrade_windows.go swapBinary() 是同一套动作，三处要一起改。
  const downloadCmd = os === "Windows"
    ? `$dir = Join-Path $HOME '.local\\bin'; New-Item -ItemType Directory -Force $dir | Out-Null; $target = Join-Path $dir '${binaryName}'; Remove-Item \"$target.old\" -Force -ErrorAction SilentlyContinue; Invoke-WebRequest -Uri '${downloadUrl}' -OutFile \"$target.new\"; if (Test-Path $target) { Move-Item $target \"$target.old\" -Force -ErrorAction Stop }; Move-Item \"$target.new\" $target -Force; $userPath = [Environment]::GetEnvironmentVariable('Path', 'User'); if (-not (($userPath -split ';') -contains $dir)) { [Environment]::SetEnvironmentVariable('Path', (($dir, $userPath) -join ';'), 'User') }; $env:Path = \"$dir;$env:Path\"`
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

type InstallMethod = "curl" | "wget" | "manual" | "download"

/**
 * 代码块统一黑底白字。
 *
 * 写死颜色而不是用主题变量：终端里就是这个样子，深浅色主题下都该保持一致——
 * 命令块跟着主题变浅会让人分不清哪些是要照抄的内容。
 */
/**
 * 终端配色写成内联 style，不走 Tailwind 类。
 *
 * Tailwind v4 按静态字符串扫模板，颜色类藏在常量里能不能被扫到不该由我们赌；
 * 而且这个配色本来就该写死——终端里就是这个样子，跟着主题变浅会让人分不清
 * 哪些是要照抄的内容。
 */
const CODE_BLOCK_STYLE = { backgroundColor: "#18181b", color: "#f4f4f5" } as const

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
  run,
}: {
  os: OsTab
  serverOrigin: string
  daemonKey: string
  platform: string
  manual: string
  /** 装好之后的启动命令。手动下载那栏要用它收尾。 */
  run: string
}) {
  const [method, setMethod] = useState<InstallMethod>("curl")
  const isDownload = method === "download"
  // download 这一栏给的是文件不是命令，下面的命令框对它没有意义。
  const content = isDownload
    ? ""
    : method === "manual"
      ? manual
      // 注释说清这一条做了什么：命令很长，光看看不出它会一路装到启动。
      // sh 和 PowerShell 的行注释都是 #，两个平台通用。
      : `# 一键下载安装启动\n${onlineInstallCommand(os, serverOrigin, daemonKey, platform, method)}`
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    if (await copyToClipboard(content)) setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <div className="space-y-2">
      {/* 平台在上面的下拉里选，这里再报一次：命令是长的，复制之前得能确认装的是哪个 */}
      <div className="text-[11px] text-[hsl(var(--muted-foreground))]">
        安装电脑连接程序（{platform}）
      </div>
      <div className="flex items-center gap-1">
        {(["curl", "wget", "manual", "download"] as InstallMethod[]).map((item) => (
          <button
            key={item}
            type="button"
            onClick={() => setMethod(item)}
            className={`rounded-md px-2 py-1 text-[11px] ${method === item
              ? "bg-[hsl(var(--primary))] font-medium text-[hsl(var(--primary-foreground))]"
              : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
            }`}
          >
            {item === "manual"
              ? "手动执行"
              : item === "download"
                ? "手动下载"
                : `via ${item}`}
          </button>
        ))}
      </div>
      {isDownload ? (
        <div className="space-y-1.5 rounded-lg bg-[hsl(var(--muted))] px-3 py-2">
          <a
            href={`/api/daemon/download/${platform}`}
            download
            className="inline-flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-[11px] font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90"
          >
            <Download size={12} />
            下载电脑连接程序（{platform}）
          </a>
          <div className="text-[11px] text-[hsl(var(--muted-foreground))]">
            {/* 安装脚本会自己解隔离；手动下载的没人做这件事，不说用户会卡在这里 */}
            {os === "macOS"
              ? "下载后放进 PATH 并加可执行权限；macOS 首次运行会拦截，需要执行 xattr -d com.apple.quarantine <文件>。"
              : os === "Windows"
                ? "下载后放进 PATH 即可；首次运行 SmartScreen 可能拦截，选择「仍要运行」。已经装过并且正在运行时，覆盖会提示文件被占用——先在上面的电脑列表里停止它，或改用一键安装（会自动替换）。"
                : "下载后放进 PATH 并执行 chmod +x。"}
          </div>
          {/* 光下载下来还不算装好，最后这条才是让它连上后端的那一步。
              复用 getInstructions 里的 run，别在这儿另写一份。 */}
          <div
            className="whitespace-pre-wrap break-all rounded-lg px-3 py-2 font-mono text-[11px] leading-5"
            style={CODE_BLOCK_STYLE}
          >
            <div className="opacity-60"># 启动</div>
            <div>{run}</div>
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-2">
          <div
            className="min-w-0 flex-1 whitespace-pre-wrap break-all rounded-lg px-3 py-2 font-mono text-[11px] leading-5"
            style={CODE_BLOCK_STYLE}
          >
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
      )}
      <CommonCommands serverOrigin={serverOrigin} daemonKey={daemonKey} />
    </div>
  )
}

/**
 * 装完之后常用的几条命令。
 *
 * 只列真实存在的命令与参数——照着这里敲不通比不写更糟。connect 用当前的后端地址
 * 和密钥填好，其余的参数写成占位符，因为 ID 要先 list 出来才知道。
 */
function CommonCommands({
  serverOrigin,
  daemonKey,
}: {
  serverOrigin: string
  daemonKey: string
}) {
  // 默认只露最常用的两条：连上、看状态。装完当下就需要这两个，其余的等出问题
  // 或者要换版本时才用得上，一次全铺开反而看不清重点。
  const [expanded, setExpanded] = useState(false)

  const commands: Array<{ command: string; description: string }> = [
    {
      command: `blade daemon connect --backend ${serverOrigin} --key ${daemonKey} -d`,
      description: "连上后端并后台运行，这台电脑就能被智能体使用",
    },
    { command: "blade daemon list", description: "看有哪些连接程序、各自什么状态和版本" },
    { command: "blade daemon restart <ID>", description: "按原配置重启，更新过就换到新版本" },
    { command: "blade daemon start <ID>", description: "重新拉起一个已经停掉的" },
    { command: "blade daemon kill <PID>", description: "停掉某一个；--all 停掉全部" },
    {
      command: "blade daemon upgrade <MACHINE_ID>",
      description: "升级到服务端提供的版本，--check 只看不升",
    },
    { command: "blade daemon prune", description: "清掉已经死掉的记录" },
  ]
  const visible = expanded ? commands : commands.slice(0, 2)

  return (
    <div className="space-y-2">
      <div className="text-[11px] text-[hsl(var(--muted-foreground))]">常用命令</div>
      {/* 所有命令放一个框：它们是一份速查表，逐条分块反而看不出这是同一组东西。
          注释在上、命令在下，跟在终端里写脚本的样子一致。 */}
      <div
        className="whitespace-pre-wrap break-all rounded-lg px-3 py-2 font-mono text-[11px] leading-5"
        style={CODE_BLOCK_STYLE}
      >
        {visible.map((item, index) => (
          <div key={item.command} className={index > 0 ? "mt-2" : undefined}>
            <div className="opacity-60"># {item.description}</div>
            <div>{item.command}</div>
          </div>
        ))}
        {expanded ? (
          // 占位符说明也是注释，跟在最后一条命令后面，不另起一块浅色文字。
          // 三个占位符各不相同，照着 list 抄对应的那一列就行。
          <div className="mt-2 opacity-60">
            # &lt;ID&gt; 是 blade daemon list 的第一列，&lt;PID&gt; 和
            &lt;MACHINE_ID&gt; 各是同名的那一列
          </div>
        ) : null}
        {/* 展开按钮也放框里：它管的是这个框的内容，挪到外面会显得像跟整段有关 */}
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="mt-2 block opacity-60 hover:opacity-100"
        >
          {expanded ? "# 收起" : `# 更多（${commands.length - visible.length}）`}
        </button>
      </div>
    </div>
  )
}

const OS_OPTIONS = [
  { value: "macOS" as OsTab, label: "macOS" },
  { value: "Linux" as OsTab, label: "Linux" },
  { value: "Windows" as OsTab, label: "Windows" },
]

const ARCH_OPTIONS = [
  { value: "arm64", label: "arm64" },
  { value: "amd64", label: "x86_64" },
]

/**
 * 安装说明：一个选择器，默认停在当前系统。
 *
 * 原来分成「当前系统」和「其他版本」两块，同样的内容写了两遍——两边都要改、
 * 容易只改一边。而且给别人装的时候，用户得先意识到"我要的不是当前系统"才会
 * 去展开另一块。合成一个之后，切换系统就是换个下拉。
 */
function PlatformInstructions({ serverOrigin, daemonKey }: { serverOrigin: string; daemonKey: string }) {
  const detected = detectPlatform()
  const currentOs: OsTab = detected.startsWith("darwin")
    ? "macOS"
    : detected.startsWith("windows")
      ? "Windows"
      : "Linux"
  const currentArch = detectArch()

  const [selectedOs, setSelectedOs] = useState<OsTab>(currentOs)
  const [selectedArch, setSelectedArch] = useState(currentArch)

  const isCurrent = selectedOs === currentOs && selectedArch === currentArch
  const platform = platformForOs(selectedOs, selectedArch)
  const { setup, run } = getInstructions(selectedOs, serverOrigin, daemonKey, selectedArch)

  return (
    <div className="space-y-2">
      {/* 下载链接已经移进「手动下载」那一栏，这里只剩平台选择 */}
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={selectedOs}
          onChange={(event) => setSelectedOs(event.target.value as OsTab)}
          className="rounded border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1 text-[11px] text-[hsl(var(--foreground))] outline-none"
        >
          {OS_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <select
          value={selectedArch}
          onChange={(event) => setSelectedArch(event.target.value)}
          className="rounded border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1 text-[11px] text-[hsl(var(--foreground))] outline-none"
        >
          {ARCH_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        {/* 只在停在本机平台时标一下。切走之后不提示："安装电脑连接程序（linux-amd64）"
            那一行已经说清了装的是哪个平台，再补一句反而是噪音。 */}
        {isCurrent ? (
          <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
            适配当前系统（{platformLabel(currentOs, currentArch)}）
          </span>
        ) : null}
      </div>
      <InstallCommandTabs
        os={selectedOs}
        serverOrigin={serverOrigin}
        daemonKey={daemonKey}
        platform={platform}
        manual={[...setup, "# 启动", run].join("\n")}
        run={run}
      />
    </div>
  )
}

function platformLabel(os: OsTab, arch = detectArch()): string {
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
