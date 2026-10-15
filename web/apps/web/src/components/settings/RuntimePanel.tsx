import { apiFetch, userPreferencesApi } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { copyToClipboard } from "@/lib/utils"
import { Button } from "@blade-hq/ui/composites/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, Monitor } from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import { toast } from "sonner"
import { getDesktopMachineStatus, isDesktopClient } from "@/agent/lib/desktop-bridge"
import { PlatformInstructions } from "./PlatformInstructions"
import { DaemonCard, SandboxCard } from "./RuntimeComputerCards"
import {
  CODE_BLOCK_STYLE,
  type DaemonListResponse,
  getDefaultShellRuntime,
  InlineLoading,
  openAgentCliSession,
  openRoam,
  RuntimeListLoading,
  supportsRoam,
} from "./runtime-shared"

// 管理页「运行资源」按需加载的是本模块，资源限制面板从这里转出。
export { SandboxLimitsPanel } from "./SandboxLimitsPanel"

/**
 * 设备变更后统一失效电脑相关缓存：设置里的「设备与连接」列表，以及账号电脑清单
 * （首页与对话详情的连接器菜单读同一份缓存）。后者不失效的话，用户连接/移除电脑后
 * 要刷新页面才能在各处菜单看到变化。
 */
function invalidateComputerCaches(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.computers.daemonList })
  void queryClient.invalidateQueries({ queryKey: queryKeys.computers.accountComputers })
}

export function RuntimePanel({ children }: { children?: ReactNode }) {
  const queryClient = useQueryClient()
  // 内置 Web 固定连本站后端：设备命令和下载链接都用当前站点来源，避免 API 已经
  // 同源、提示用户复制的命令却还指着旧地址。
  const serverOrigin = window.location.origin

  const listQuery = useQuery({
    queryKey: queryKeys.computers.daemonList,
    queryFn: () => apiFetch<DaemonListResponse>("/api/daemon/instances"),
    // 后端没有设备上下线的推送，只能轮询（会话顶栏读的也是这份缓存）。
    refetchInterval: 5000,
  })

  const desktopStatusQuery = useQuery({
    queryKey: ["desktop-machine-status"],
    queryFn: getDesktopMachineStatus,
    enabled: isDesktopClient(),
    refetchInterval: 1000,
  })

  const sandboxVersionQuery = useQuery({
    queryKey: queryKeys.computers.upgradeStatus,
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

  const daemonKey = listQuery.data?.key ?? null
  const instances = listQuery.data?.instances ?? []
  const [computerOrder, setComputerOrder] = useState<string[]>([])
  const localStatus = desktopStatusQuery.data
  const localConnectionStatus = localStatus?.state === "failed" ? "连接失败"
    : localStatus?.state === "connecting" ? "连接已启动"
      : localStatus?.state === "disconnected" || localStatus?.state === "idle" ? "已断开" : "查询中…"
  const [selectedComputerId, setSelectedComputerId] = useState("sandbox")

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

  return (
    <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
      {isDesktopClient() ? (
        <div className="rounded-lg border border-border bg-card px-4 py-3 text-sm">
          <div className="flex items-center justify-between gap-3">
            <span>客户端本机连接</span>
            <span className="text-xs text-muted-foreground">{localConnectionStatus}</span>
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            {localStatus?.detail || "电脑是否在线请查看下方列表；使用时在会话里选择电脑。"}
          </div>
        </div>
      ) : null}

      {/* 我的电脑 */}
      <div className="text-[11px] font-medium tracking-wide text-muted-foreground">
        我的电脑
      </div>

      {listQuery.isLoading ? (
        <RuntimeListLoading />
      ) : (
        <Tabs
          value={selectedComputerId}
          onValueChange={setSelectedComputerId}
          className="overflow-hidden rounded-xl border border-border bg-card"
        >
          <TabsList aria-label="我的电脑" className="flex gap-1 overflow-x-auto border-b border-border p-1.5">
            <ComputerTab
              value="sandbox"
              name="云电脑沙盒"
              selected={selectedComputerId === "sandbox"}
            />
            {orderedInstances.map((inst) => (
              <ComputerTab
                key={inst.id}
                value={inst.id}
                name={inst.label}
                selected={selectedComputerId === inst.id}
              />
            ))}
          </TabsList>

          <TabsContent value="sandbox">
            <SandboxCard
              description="智能体在云电脑中处理任务"
              versionLabel={sandboxVersionLabel}
            />
          </TabsContent>

          {orderedInstances.filter((instance) => instance.id === selectedComputerId).map((inst) => {
          return (
            <TabsContent key={inst.id} value={inst.id}>
            <DaemonCard
              instance={inst}
              embedded
              onRefresh={() => invalidateComputerCaches(queryClient)}
              onOpenCli={() => openAgentCliSession(inst.id, getDefaultShellRuntime(inst.os))}
              onOpenRoam={supportsRoam(inst.os) ? () => openRoam(inst.id) : undefined}
            />
            </TabsContent>
          )
          })}
        </Tabs>
      )}

      {/* 底部：密钥 + 启动命令 + 下载 */}
      <div className="space-y-3 rounded-xl border border-border bg-card p-4">
        <div className="text-xs font-medium text-foreground">添加电脑</div>

        {/* 密钥 */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <div className="text-[11px] text-muted-foreground">连接密钥</div>
            {!listQuery.isLoading && daemonKey ? (
              <div className="flex gap-1.5">
                <Button
                  type="button"
                  onClick={() => generateKeyMutation.mutate()}
                  disabled={generateKeyMutation.isPending}
                  className="text-[11px] text-muted-foreground hover:text-foreground"
                >
                  重置
                </Button>
                <span className="text-[11px] text-border">·</span>
                <Button
                  type="button"
                  onClick={() => revokeKeyMutation.mutate()}
                  disabled={revokeKeyMutation.isPending}
                  className="text-[11px] hover:text-destructive"
                >
                  作废
                </Button>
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
            <Button
              type="button"
              onClick={() => generateKeyMutation.mutate()}
              disabled={generateKeyMutation.isPending}
              className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              {generateKeyMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
              生成密钥
            </Button>
          )}
        </div>

        {/* 按系统区分的说明 */}
        {!listQuery.isLoading && daemonKey ? <PlatformInstructions serverOrigin={serverOrigin} daemonKey={daemonKey} /> : null}
      </div>

      {children}
    </div>
  )
}

function ComputerTab({
  value,
  name,
  selected,
}: {
  value: string
  name: string
  selected: boolean
}) {
  return (
    <TabsTrigger
      value={value}
      className={`flex min-w-0 flex-1 items-center gap-2 rounded-md border px-3 py-2 text-left text-xs transition-colors ${
        selected
          ? "border-primary bg-primary font-semibold text-primary-foreground shadow-sm"
          : "border-transparent text-muted-foreground hover:text-foreground"
      }`}
    >
      <Monitor size={14} className="shrink-0" />
      <span className="truncate">{name}</span>
    </TabsTrigger>
  )
}
