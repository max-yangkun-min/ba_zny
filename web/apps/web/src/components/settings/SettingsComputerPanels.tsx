import { userPreferencesApi } from "@/agent"
import {
  copyExtensionFolder,
  extensionReadyState,
  getBrowserExtensionConnection,
  getExtensionStatus,
  isDesktopClient,
  openExtensionFolder,
  openExtensionBrowser,
  prepareExtensionPackage,
} from "@/agent/lib/desktop-bridge"
import { queryKeys } from "@/lib/query-keys"
import { Button } from "@blade-hq/ui/composites/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { useQuery } from "@tanstack/react-query"
import { Loader2, MonitorX, RotateCcw, Settings } from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"

// 「设备与连接」页里设置弹窗自己提供的部分：云电脑维护（重启 / 升级 / 重置及其确认框）
// 和浏览器插件下载入口。电脑列表本身在 RuntimePanel。

export async function getResetComputerErrorMessage(error: unknown): Promise<string> {
  return await getComputerActionErrorMessage(error, "重置失败")
}

export async function getComputerActionErrorMessage(
  error: unknown,
  fallbackMessage: string,
): Promise<string> {
  if (
    error instanceof Error &&
    "response" in error &&
    typeof (error as { response?: Response }).response?.clone === "function"
  ) {
    const response = (error as { response: Response }).response
    try {
      const payload = (await response.clone().json()) as { detail?: unknown; message?: unknown }
      const detail = typeof payload.detail === "string" ? payload.detail : null
      const message = typeof payload.message === "string" ? payload.message : null
      return detail ?? message ?? error.message
    } catch {
      return error.message
    }
  }
  return error instanceof Error ? error.message : fallbackMessage
}

export function ResetComputerConfirmDialog({
  resetting,
  onCancel,
  onConfirm,
}: {
  resetting: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel()
      }}
    >
      <DialogContent showCloseButton={false} className="w-full max-w-md gap-0 p-0">
        <DialogDescription className="sr-only">确认重置持久环境</DialogDescription>
        <div className="flex items-center gap-2 border-b border-border px-5 py-4">
          <MonitorX size={16} className="text-destructive" />
          <DialogTitle className="text-sm font-semibold text-foreground">
            重置持久环境
          </DialogTitle>
        </div>
        <div className="px-5 py-4 text-sm leading-6 text-foreground">
          重置后，所有装过的工具、登录状态、个人文件都会清空，无法恢复。确定重置吗？
        </div>
        <div className="flex justify-end gap-2 border-t border-border px-5 py-4">
          <Button
            type="button"
            onClick={onCancel}
            disabled={resetting}
            className="rounded-md px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            取消
          </Button>
          <Button
            type="button"
            onClick={onConfirm}
            disabled={resetting}
            className="inline-flex items-center gap-1.5 rounded-md bg-destructive px-3 py-1.5 text-xs font-medium text-destructive-foreground transition-colors hover:opacity-90 disabled:opacity-50"
          >
            {resetting ? <Loader2 size={13} className="animate-spin" /> : null}
            确认重置
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function UpgradeComputerConfirmDialog({
  upgrading,
  targetVersion,
  onCancel,
  onConfirm,
}: {
  upgrading: boolean
  targetVersion: string | null
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel()
      }}
    >
      <DialogContent showCloseButton={false} className="w-full max-w-md gap-0 p-0">
        <DialogDescription className="sr-only">确认升级云电脑系统</DialogDescription>
        <div className="flex items-center gap-2 border-b border-border px-5 py-4">
          <Settings size={16} className="text-primary" />
          <DialogTitle className="text-sm font-semibold text-foreground">
            升级系统
          </DialogTitle>
        </div>
        <div className="space-y-2 px-5 py-4 text-sm leading-6 text-foreground">
          <p>
            升级后，个人文件和大部分配置会保留。
            {targetVersion ? `将升级到 ${targetVersion}。` : null}
          </p>
          <p>在系统里安装的软件、登录状态会丢失，需要重新安装和登录。</p>
          <p>正在运行的任务会被中断。确定升级吗？</p>
        </div>
        <div className="flex justify-end gap-2 border-t border-border px-5 py-4">
          <Button
            type="button"
            onClick={onCancel}
            disabled={upgrading}
            className="rounded-md px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            取消
          </Button>
          <Button
            type="button"
            onClick={onConfirm}
            disabled={upgrading}
            className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:opacity-90 disabled:opacity-50"
          >
            {upgrading ? <Loader2 size={13} className="animate-spin" /> : null}
            确认升级
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function RestartSandboxConfirmDialog({
  restarting,
  onCancel,
  onConfirm,
}: {
  restarting: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel()
      }}
    >
      <DialogContent showCloseButton={false} className="w-full max-w-md gap-0 p-0">
        <DialogDescription className="sr-only">确认重启云电脑</DialogDescription>
        <div className="flex items-center gap-2 border-b border-border px-5 py-4">
          <RotateCcw size={16} className="text-primary" />
          <DialogTitle className="text-sm font-semibold text-foreground">重启云电脑</DialogTitle>
        </div>
        <div className="space-y-2 px-5 py-4 text-sm leading-6 text-foreground">
          <p>重启会中断正在运行的进程；如果有可用的系统更新，会自动使用新版本。</p>
          <p>用户文件和产品登录状态会保留；重启当前镜像时已安装工具也会保留。</p>
          <p>如果切换到更新的镜像，写在旧容器层里的系统级软件需要重新安装。</p>
          <p>浏览器登录态默认不持久化；切换到更新镜像后需要重新登录。</p>
          <p>确定重启云电脑吗？</p>
        </div>
        <div className="flex justify-end gap-2 border-t border-border px-5 py-4">
          <Button type="button" onClick={onCancel} disabled={restarting} className="rounded-md px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent disabled:opacity-50">取消</Button>
          <Button type="button" onClick={onConfirm} disabled={restarting} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:opacity-90 disabled:opacity-50">
            {restarting ? <Loader2 size={13} className="animate-spin" /> : null}
            确认重启
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function getComputerUpgradeDescription(
  status:
    | Awaited<ReturnType<typeof userPreferencesApi.getComputerUpgradeStatus>>
    | undefined,
): string {
  if (!status) return "暂无可升级的新版本。"

  switch (status.reason) {
    case "upgrade_available":
      return `发现新版本 ${status.target_version ?? ""}，当前 ${status.current_version ?? ""}，可升级。`
    case "current_latest":
      return `当前系统为 latest 版本，无法判断是否最新；升级将更新到 ${status.target_version ?? ""}。`
    case "up_to_date":
      return `已是最新版本（${status.current_version ?? ""}）。`
    case "no_target":
      return "暂无可升级的新版本。"
    case "no_container":
      return "尚未创建持久环境，无需升级。"
  }
}

export function ComputerMaintenancePanel({
  isSavingConfig,
  resettingComputer,
  restartingSandbox,
  upgradingComputer,
  onRequestResetComputer,
  onRequestRestartSandbox,
  onRequestUpgradeComputer,
}: {
  isSavingConfig: boolean
  resettingComputer: boolean
  restartingSandbox: boolean
  upgradingComputer: boolean
  onRequestResetComputer: () => void
  onRequestRestartSandbox: () => void
  onRequestUpgradeComputer: (targetVersion: string | null) => void
}) {
  const upgradeStatusQuery = useQuery({
    queryKey: queryKeys.computers.upgradeStatus,
    queryFn: () => userPreferencesApi.getComputerUpgradeStatus(),
  })
  const upgradeStatus = upgradeStatusQuery.data
  const upgradeDescription = upgradeStatusQuery.isLoading
    ? "正在检查可用升级。"
    : getComputerUpgradeDescription(upgradeStatus)

  return (
    <div className="space-y-2">
      <div className="text-[11px] font-medium tracking-wide text-muted-foreground">
        云电脑维护
      </div>
      <div className="flex items-center justify-between gap-3 rounded-lg border border-current bg-card px-3 py-2">
        <div className="min-w-0">
          <div className="text-sm text-foreground">重启云电脑</div>
          <div className="mt-1 text-xs leading-5 text-muted-foreground">
            中断正在运行的进程；保留个人文件和登录状态，有新镜像时自动升级。
          </div>
        </div>
        <Button
          type="button"
          onClick={onRequestRestartSandbox}
          disabled={isSavingConfig || restartingSandbox}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-current px-3 py-1.5 text-xs font-medium text-primary transition-colors disabled:cursor-not-allowed disabled:opacity-50"
        >
          {restartingSandbox ? <Loader2 size={13} className="animate-spin" /> : null}
          重启
        </Button>
      </div>
      <div className="flex items-center justify-between gap-3 rounded-lg border border-current bg-card px-3 py-2">
        <div className="min-w-0">
          <div className="text-sm text-foreground">升级云电脑</div>
          <div className="mt-1 text-xs leading-5 text-muted-foreground">
            {upgradeDescription}
          </div>
        </div>
        <Button
          type="button"
          onClick={() => onRequestUpgradeComputer(upgradeStatus?.target_version ?? null)}
          disabled={
            isSavingConfig ||
            upgradingComputer ||
            upgradeStatusQuery.isLoading ||
            upgradeStatus?.upgrade_available !== true
          }
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-current px-3 py-1.5 text-xs font-medium text-primary transition-colors disabled:cursor-not-allowed disabled:opacity-50"
        >
          {upgradingComputer ? <Loader2 size={13} className="animate-spin" /> : null}
          升级
        </Button>
      </div>
      <div className="flex items-center justify-between gap-3 rounded-lg border border-current bg-card px-3 py-2">
        <div className="min-w-0">
          <div className="text-sm text-foreground">重置云电脑</div>
          <div className="mt-1 text-xs leading-5 text-muted-foreground">
            清空已装工具、登录状态和个人文件，此操作无法恢复。
          </div>
        </div>
        <Button
          type="button"
          onClick={onRequestResetComputer}
          disabled={isSavingConfig || resettingComputer}
          className="shrink-0 rounded-md border border-current px-3 py-1.5 text-xs font-medium text-destructive transition-colors disabled:cursor-not-allowed disabled:opacity-50"
        >
          重置
        </Button>
      </div>
    </div>
  )
}

export function ConnectionPanel() {
  return (
    <div className="mt-4 space-y-3">
      <div className="text-[11px] font-medium tracking-wide text-muted-foreground">服务连接与浏览器</div>
      <div className="rounded-lg border border-border bg-card px-3 py-2">
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-sm">Blade Browser Agent</div>
            <div className="mt-0.5 text-xs text-muted-foreground">连接并操作你的浏览器</div>
          </div>
          <a href="/api/browser/extension.zip" download className="shrink-0 rounded-md border border-border px-3 py-1.5 text-xs">下载插件</a>
        </div>
        <div className="mt-2 text-xs leading-5 text-muted-foreground">
          下载后解压，在 Chrome 或 Edge 打开扩展管理页，开启“开发者模式”，选择“加载已解压的扩展程序”。插件会沿用当前服务器地址，首次使用时按插件页面提示登录。
        </div>
      </div>
      <DesktopExtensionPanel />
    </div>
  )
}

function DesktopExtensionPanel() {
  const desktop = isDesktopClient()
  const [status, setStatus] = useState<{ state: string; buildId?: string; detail?: string } | null>(null)
  const [installing, setInstalling] = useState(false)
  const [connection, setConnection] = useState<{
    online: boolean
    clients: Array<{ build_id?: string | null }>
  } | null>(null)

  useEffect(() => {
    if (!desktop) return
    void Promise.all([getExtensionStatus(), getBrowserExtensionConnection()]).then(([nextStatus, nextConnection]) => {
      setStatus(nextStatus)
      setConnection(nextConnection)
    })
    const timer = window.setInterval(() => {
      void getExtensionStatus().then(setStatus).catch(() => setStatus(null))
      void getBrowserExtensionConnection().then(setConnection).catch(() => setConnection(null))
    }, 5000)
    return () => window.clearInterval(timer)
  }, [desktop])

  if (!desktop) return null

  // 仍需用户确认一次「加载已解压的扩展程序」，客户端无法代劳。
  const install = async () => {
    setInstalling(true)
    try {
      const nextStatus = await prepareExtensionPackage()
      if (nextStatus) setStatus(nextStatus)
      if (!nextStatus || nextStatus.state !== "prepared") {
        throw new Error(nextStatus?.detail || "插件文件尚未准备完成，请重试")
      }
      toast.success("插件文件已准备，请按下方步骤加载")
    } catch (error) {
      setStatus(await getExtensionStatus())
      toast.error(error instanceof Error ? error.message : "浏览器插件准备失败")
    } finally {
      setInstalling(false)
    }
  }

  const preparing = installing || status?.state === "updating"
  const readiness = extensionReadyState({
    preparedBuildId: status?.buildId,
    online: Boolean(connection?.online),
    connectedBuildId: connection?.clients.find((client) => client.build_id === status?.buildId)?.build_id
      ?? connection?.clients.find((client) => client.build_id)?.build_id
      ?? null,
  })
  const readinessLabel = status?.state === "failed"
    ? "更新失败"
    : status?.state === "updating" || installing
      ? "更新中"
      : status?.state === "prepared"
        ? readiness === "updated"
          ? "更新已生效"
          : readiness === "connected"
            ? "插件已连接"
            : "文件已准备"
      : readiness === "updated"
        ? "更新已生效"
        : readiness === "connected"
          ? "插件已连接"
          : readiness === "prepared"
            ? "文件已准备"
            : "未准备"

  return (
    <div className="mt-3 rounded-lg border border-border bg-[hsl(var(--muted))/0.25] px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="text-sm">桌面端浏览器插件</div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            按下面三步加载插件，浏览器只需首次确认一次。
          </div>
        </div>
        <span className="text-xs text-muted-foreground">{readinessLabel}</span>
      </div>
      {status?.detail ? <div className="mt-1 text-xs text-destructive">{status.detail}</div> : null}
      <div className="mt-2 space-y-1.5 text-xs leading-5 text-muted-foreground">
        <div className="rounded-md bg-background px-2 py-1.5">
          <div className="font-medium text-foreground">1. 准备插件文件</div>
          <div>点击“准备插件文件”，等待状态变为“文件已准备”。然后点击“打开目录”，或点击“复制目录”备用。</div>
        </div>
        <div className="rounded-md bg-background px-2 py-1.5">
          <div className="font-medium text-foreground">2. 在浏览器加载插件</div>
          <ol className="mt-1 list-decimal space-y-0.5 pl-4">
            <li>点击下方“在 Chrome 中加载”或“在 Edge 中加载”，打开扩展管理页。客户端会复制插件目录，方便下一步选择。</li>
            <li>在扩展管理页右上角找到“开发者模式”开关并开启。</li>
            <li>点击页面左上角出现的“加载已解压的扩展程序”。</li>
            <li>在文件夹选择窗口中选择上一步显示的实际目录，确认选择该目录本身（不要选择 Downloads 中的旧插件压缩包）。</li>
          </ol>
        </div>
        <div className="rounded-md bg-background px-2 py-1.5">
          <div className="font-medium text-foreground">3. 登录并完成验证</div>
          <ol className="mt-1 list-decimal space-y-0.5 pl-4">
            <li>在扩展卡片上确认 Blade Browser Agent 已启用。</li>
            <li>点击浏览器工具栏中的 Blade 插件图标，在插件页面点击“登录”。</li>
            <li>回到客户端，状态显示“插件已连接”后即可使用。</li>
            <li>以后更新插件文件时，先点击“准备插件文件”，再回到扩展管理页，在 Blade 扩展卡片上点击“重新加载”；无需重新选择目录。</li>
          </ol>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        <button type="button" onClick={() => void install()} disabled={preparing} className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50">
          {preparing ? "准备中…" : "准备插件文件"}
        </button>
        {(["chrome", "edge"] as const).map((browser) => (
          <button key={browser} type="button" disabled={preparing || !status?.buildId} onClick={() => void openExtensionBrowser(browser).catch((error) => toast.error(error instanceof Error ? error.message : "打开浏览器失败"))} className="rounded-md border border-border px-3 py-1.5 text-xs disabled:opacity-50">
            在 {browser === "chrome" ? "Chrome" : "Edge"} 中加载
          </button>
        ))}
        <button type="button" onClick={() => void copyExtensionFolder().then(() => toast.success("插件目录已复制")).catch(() => toast.error("复制目录失败"))} className="rounded-md border border-border px-3 py-1.5 text-xs">复制目录</button>
        <button type="button" onClick={() => void openExtensionFolder().catch(() => toast.error("打开插件目录失败"))} className="rounded-md border border-border px-3 py-1.5 text-xs">打开目录</button>
      </div>
      <div className="mt-2 text-xs leading-5 text-muted-foreground">
        切换服务器后，请在插件自己的设置中修改服务器地址并重新登录；客户端不会覆盖插件已经保存的服务器和登录状态。
      </div>
    </div>
  )
}
