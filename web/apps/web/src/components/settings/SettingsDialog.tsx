import { useConfigStore } from "@/stores/config-store"
import {
  apiFetch,
  sessionsApi,
  userPreferencesApi,
  useAuthStore,
  useSessionStore,
} from "@/agent"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Check,
  Bot,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  Loader2,
  Monitor,
  MonitorX,
  RotateCcw,
  Settings,
  UserRound,
  Variable,
  Wrench,
  X,
} from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import { useRenderModeStore } from "@/stores/render-mode-store"

import { ApiKeysPanel } from "./ApiKeysPanel"
import { AsrCard } from "./AsrCard"
import { EnvBucketsPanel } from "./EnvBucketsPanel"
import { RuntimePanel } from "./RuntimePanel"
import { UserProfileSettingsPanel } from "./UserProfileSettingsPanel"
import { SentryCard } from "./SentryCard"
import { WebAccessCard } from "./WebAccessCard"

export type SettingsTab =
  | "general"
  | "profile"
  | "api-keys"
  | "env-buckets"
  | "advanced"
  | "runtime"

interface SettingsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId?: string | null
  sessionMemoryEnabled?: boolean | null
}

export function SettingsDialog({
  open,
  onOpenChange,
  sessionId,
  sessionMemoryEnabled,
}: SettingsDialogProps) {
  const backendUrl = useConfigStore((state) => state.backendUrl)
  const browserUrl = useConfigStore((state) => state.browserUrl)
  const saveConfig = useConfigStore((state) => state.saveConfig)
  const configLoading = useConfigStore((state) => state.loading)
  const isAdmin = useAuthStore((state) => state.user?.is_admin ?? false)
  const userId = useAuthStore((state) => state.user?.id ?? "")
  const [, navigate] = useLocation()

  const [tab, setTab] = useState<SettingsTab>("general")
  const [backendUrlDraft, setBackendUrlDraft] = useState("")
  const [browserUrlDraft, setBrowserUrlDraft] = useState("")
  const [memoryDefaultEnabled, setMemoryDefaultEnabled] = useState(true)
  const [currentSessionMemoryEnabled, setCurrentSessionMemoryEnabled] = useState(true)
  const [isSavingConfig, setIsSavingConfig] = useState(false)
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false)
  const [resettingComputer, setResettingComputer] = useState(false)
  const [restartSandboxConfirmOpen, setRestartSandboxConfirmOpen] = useState(false)
  const [restartingSandbox, setRestartingSandbox] = useState(false)
  const [upgradeConfirmOpen, setUpgradeConfirmOpen] = useState(false)
  const [upgradeTargetVersion, setUpgradeTargetVersion] = useState<string | null>(null)
  const queryClient = useQueryClient()

  useEffect(() => {
    if (!open) return
    setBackendUrlDraft(backendUrl)
    setBrowserUrlDraft(browserUrl)
    setCurrentSessionMemoryEnabled(sessionMemoryEnabled !== false)
    void userPreferencesApi
      .getUserPreference("memory.enabled")
      .then((value) => setMemoryDefaultEnabled(value !== "false"))
  }, [open, backendUrl, browserUrl, sessionMemoryEnabled])

  const handleSaveConfig = async () => {
    setIsSavingConfig(true)
    try {
      await saveConfig({
        backendUrl: backendUrlDraft.trim(),
        browserUrl: browserUrlDraft.trim(),
      })
      await userPreferencesApi.setUserPreference(
        "memory.enabled",
        memoryDefaultEnabled ? "true" : "false",
      )
      if (sessionId && currentSessionMemoryEnabled !== (sessionMemoryEnabled !== false)) {
        const result = await sessionsApi.updateSessionMemory(
          sessionId,
          currentSessionMemoryEnabled,
        )
        useSessionStore
          .getState()
          .patchSession(sessionId, { memory_enabled: result.memory_enabled })
      }
      onOpenChange(false)
    } finally {
      setIsSavingConfig(false)
    }
  }

  const handleResetComputer = async () => {
    if (resettingComputer) return
    setResettingComputer(true)
    try {
      await userPreferencesApi.resetComputer()
      toast.success("持久环境已重置")
      setResetConfirmOpen(false)
    } catch (error) {
      toast.error(await getResetComputerErrorMessage(error))
    } finally {
      setResettingComputer(false)
    }
  }

  const handleRestartSandbox = async () => {
    if (restartingSandbox) return
    setRestartingSandbox(true)
    try {
      await userPreferencesApi.restartSandbox()
      await queryClient.invalidateQueries({ queryKey: ["computer-upgrade-status"] })
      toast.success("沙盒已重启，用户文件已保留；如升级镜像请重新登录浏览器")
      setRestartSandboxConfirmOpen(false)
    } catch (error) {
      toast.error(await getComputerActionErrorMessage(error, "重启沙盒失败"))
    } finally {
      setRestartingSandbox(false)
    }
  }

  const upgradeMutation = useMutation({
    mutationFn: () => userPreferencesApi.upgradeComputer(),
    onSuccess: async () => {
      toast.success("持久环境已升级")
      setUpgradeConfirmOpen(false)
      await queryClient.invalidateQueries({ queryKey: ["computer-upgrade-status"] })
    },
    onError: async (error) => {
      toast.error(await getComputerActionErrorMessage(error, "升级失败"))
    },
  })

  if (!open) return null

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: backdrop overlay, not interactive
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-2 sm:p-4"
      onClick={() => {
        if (!isSavingConfig) onOpenChange(false)
      }}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: stop propagation on modal container */}
      <div
        className="flex h-[min(640px,calc(100vh-2rem))] w-[min(880px,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        {/* Title bar */}
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-[hsl(var(--border))] px-4">
          <div className="font-mono text-sm font-semibold text-[hsl(var(--foreground))]">
            设置
          </div>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            disabled={isSavingConfig}
            className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:opacity-50"
            aria-label="关闭设置弹窗"
          >
            <X size={14} />
          </button>
        </div>

        {/* Body: left tabs + right panel */}
        <div className="flex flex-1 flex-col overflow-hidden sm:flex-row">
          <nav className="flex w-full shrink-0 gap-0.5 overflow-x-auto border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] p-2 sm:w-44 sm:flex-col sm:overflow-x-visible sm:border-b-0 sm:border-r">
            <TabButton
              icon={<Settings size={13} />}
              label="通用"
              active={tab === "general"}
              onClick={() => setTab("general")}
            />
            <TabButton
              icon={<UserRound size={13} />}
              label="我的资料"
              active={tab === "profile"}
              onClick={() => setTab("profile")}
            />
            <TabButton
              icon={<KeyRound size={13} />}
              label="API Keys"
              active={tab === "api-keys"}
              onClick={() => setTab("api-keys")}
            />
            <TabButton
              icon={<Variable size={13} />}
              label="环境变量"
              active={tab === "env-buckets"}
              onClick={() => setTab("env-buckets")}
            />
            <TabButton
              icon={<Wrench size={13} />}
              label="高级"
              active={tab === "advanced"}
              onClick={() => setTab("advanced")}
            />
            <TabButton
              icon={<Monitor size={13} />}
              label="运行时"
              active={tab === "runtime"}
              onClick={() => setTab("runtime")}
            />
          </nav>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {tab === "general" && (
              <GeneralPanel
                backendUrlDraft={backendUrlDraft}
                setBackendUrlDraft={setBackendUrlDraft}
                browserUrlDraft={browserUrlDraft}
                setBrowserUrlDraft={setBrowserUrlDraft}
                memoryDefaultEnabled={memoryDefaultEnabled}
                setMemoryDefaultEnabled={setMemoryDefaultEnabled}
                currentSessionMemoryEnabled={currentSessionMemoryEnabled}
                setCurrentSessionMemoryEnabled={setCurrentSessionMemoryEnabled}
                sessionId={sessionId ?? null}
                isSavingConfig={isSavingConfig}
                configLoading={configLoading}
                resettingComputer={resettingComputer}
                restartingSandbox={restartingSandbox}
                upgradingComputer={upgradeMutation.isPending}
                onSave={() => void handleSaveConfig()}
                onCancel={() => onOpenChange(false)}
                onRequestResetComputer={() => setResetConfirmOpen(true)}
                onRequestRestartSandbox={() => setRestartSandboxConfirmOpen(true)}
                onRequestUpgradeComputer={(targetVersion) => {
                  setUpgradeTargetVersion(targetVersion)
                  setUpgradeConfirmOpen(true)
                }}
                onEnterPressed={() => void handleSaveConfig()}
                onEscPressed={() => {
                  if (!isSavingConfig) onOpenChange(false)
                }}
                onOpenSessionManagement={() => {
                  onOpenChange(false)
                  navigate("/sessions")
                }}
              />
            )}
            {tab === "profile" && userId ? (
              <UserProfileSettingsPanel key={userId} userId={userId} />
            ) : null}
            {tab === "api-keys" && <ApiKeysPanel active={tab === "api-keys"} />}
            {tab === "env-buckets" && <EnvBucketsPanel active={tab === "env-buckets"} />}
            {tab === "runtime" && (
              <RuntimePanel backendUrl={backendUrlDraft} />
            )}
            {tab === "advanced" && (
              <AdvancedPanel
                isAdmin={isAdmin}
                onOpenModelService={() => {
                  onOpenChange(false)
                  navigate("/settings/model-service")
                }}
              />
            )}
          </div>
        </div>
      </div>
      {resetConfirmOpen ? (
        <ResetComputerConfirmDialog
          resetting={resettingComputer}
          onCancel={() => {
            if (!resettingComputer) setResetConfirmOpen(false)
          }}
          onConfirm={() => void handleResetComputer()}
        />
      ) : null}
      {restartSandboxConfirmOpen ? (
        <RestartSandboxConfirmDialog
          restarting={restartingSandbox}
          onCancel={() => {
            if (!restartingSandbox) setRestartSandboxConfirmOpen(false)
          }}
          onConfirm={() => void handleRestartSandbox()}
        />
      ) : null}
      {upgradeConfirmOpen ? (
        <UpgradeComputerConfirmDialog
          upgrading={upgradeMutation.isPending}
          targetVersion={upgradeTargetVersion}
          onCancel={() => {
            if (!upgradeMutation.isPending) setUpgradeConfirmOpen(false)
          }}
          onConfirm={() => upgradeMutation.mutate()}
        />
      ) : null}
    </div>
  )
}

async function getResetComputerErrorMessage(error: unknown): Promise<string> {
  return await getComputerActionErrorMessage(error, "重置失败")
}

async function getComputerActionErrorMessage(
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

function ResetComputerConfirmDialog({
  resetting,
  onCancel,
  onConfirm,
}: {
  resetting: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4"
      onClick={onCancel}
      onKeyDown={(event) => {
        if (event.key === "Escape") onCancel()
      }}
    >
      <div
        className="w-full max-w-md rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-2xl"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-5 py-4">
          <MonitorX size={16} className="text-[hsl(var(--destructive))]" />
          <h3 className="text-sm font-semibold text-[hsl(var(--foreground))]">
            重置持久环境
          </h3>
        </div>
        <div className="px-5 py-4 text-sm leading-6 text-[hsl(var(--foreground))]">
          重置后，所有装过的工具、登录状态、个人文件都会清空，无法恢复。确定重置吗？
        </div>
        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button
            type="button"
            onClick={onCancel}
            disabled={resetting}
            className="rounded-md px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={resetting}
            className="inline-flex items-center gap-1.5 rounded-md bg-[hsl(var(--destructive))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--destructive-foreground))] transition-colors hover:opacity-90 disabled:opacity-50"
          >
            {resetting ? <Loader2 size={13} className="animate-spin" /> : null}
            确认重置
          </button>
        </div>
      </div>
    </div>
  )
}

function UpgradeComputerConfirmDialog({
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
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4"
      onClick={onCancel}
      onKeyDown={(event) => {
        if (event.key === "Escape") onCancel()
      }}
    >
      <div
        className="w-full max-w-md rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-2xl"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-5 py-4">
          <Settings size={16} className="text-[hsl(var(--primary))]" />
          <h3 className="text-sm font-semibold text-[hsl(var(--foreground))]">
            升级系统
          </h3>
        </div>
        <div className="space-y-2 px-5 py-4 text-sm leading-6 text-[hsl(var(--foreground))]">
          <p>
            升级后，个人文件和大部分配置会保留。
            {targetVersion ? `将升级到 ${targetVersion}。` : null}
          </p>
          <p>在系统里安装的软件、登录状态会丢失，需要重新安装和登录。</p>
          <p>正在运行的任务会被中断。确定升级吗？</p>
        </div>
        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button
            type="button"
            onClick={onCancel}
            disabled={upgrading}
            className="rounded-md px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={upgrading}
            className="inline-flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-colors hover:opacity-90 disabled:opacity-50"
          >
            {upgrading ? <Loader2 size={13} className="animate-spin" /> : null}
            确认升级
          </button>
        </div>
      </div>
    </div>
  )
}

function RestartSandboxConfirmDialog({
  restarting,
  onCancel,
  onConfirm,
}: {
  restarting: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4"
      onClick={onCancel}
      onKeyDown={(event) => {
        if (event.key === "Escape") onCancel()
      }}
    >
      <div
        className="w-full max-w-md rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-2xl"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-5 py-4">
          <RotateCcw size={16} className="text-[hsl(var(--primary))]" />
          <h3 className="text-sm font-semibold text-[hsl(var(--foreground))]">重启沙盒</h3>
        </div>
        <div className="space-y-2 px-5 py-4 text-sm leading-6 text-[hsl(var(--foreground))]">
          <p>重启会中断正在运行的进程；如果有更新的沙盒镜像，会自动使用新版本。</p>
          <p>用户文件和产品登录状态会保留；重启当前镜像时已安装工具也会保留。</p>
          <p>如果切换到更新的镜像，写在旧容器层里的系统级软件需要重新安装。</p>
          <p>浏览器登录态默认不持久化；切换到更新镜像后需要重新登录。</p>
          <p>确定重启沙盒吗？</p>
        </div>
        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button type="button" onClick={onCancel} disabled={restarting} className="rounded-md px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50">取消</button>
          <button type="button" onClick={onConfirm} disabled={restarting} className="inline-flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-colors hover:opacity-90 disabled:opacity-50">
            {restarting ? <Loader2 size={13} className="animate-spin" /> : null}
            确认重启
          </button>
        </div>
      </div>
    </div>
  )
}

function TabButton({
  icon,
  label,
  active,
  onClick,
}: {
  icon: React.ReactNode
  label: string
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex shrink-0 items-center gap-2 rounded-md px-3 py-2 text-xs font-medium transition-colors ${
        active
          ? "bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
          : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))/0.6] hover:text-[hsl(var(--foreground))]"
      }`}
    >
      {icon}
      {label}
    </button>
  )
}

interface GeneralPanelProps {
  backendUrlDraft: string
  setBackendUrlDraft: (value: string) => void
  browserUrlDraft: string
  setBrowserUrlDraft: (value: string) => void
  memoryDefaultEnabled: boolean
  setMemoryDefaultEnabled: (value: boolean) => void
  currentSessionMemoryEnabled: boolean
  setCurrentSessionMemoryEnabled: (value: boolean) => void
  sessionId: string | null
  isSavingConfig: boolean
  configLoading: boolean
  resettingComputer: boolean
  restartingSandbox: boolean
  upgradingComputer: boolean
  onSave: () => void
  onCancel: () => void
  onRequestResetComputer: () => void
  onRequestRestartSandbox: () => void
  onRequestUpgradeComputer: (targetVersion: string | null) => void
  onEnterPressed: () => void
  onEscPressed: () => void
  onOpenSessionManagement: () => void
}

function GeneralPanel(props: GeneralPanelProps) {
  const {
    backendUrlDraft,
    setBackendUrlDraft,
    browserUrlDraft,
    setBrowserUrlDraft,
    memoryDefaultEnabled,
    setMemoryDefaultEnabled,
    currentSessionMemoryEnabled,
    setCurrentSessionMemoryEnabled,
    sessionId,
    isSavingConfig,
    configLoading,
    resettingComputer,
    restartingSandbox,
    upgradingComputer,
    onSave,
    onCancel,
    onRequestResetComputer,
    onRequestRestartSandbox,
    onRequestUpgradeComputer,
    onEnterPressed,
    onEscPressed,
    onOpenSessionManagement,
  } = props

  const upgradeStatusQuery = useQuery({
    queryKey: ["computer-upgrade-status"],
    queryFn: () => userPreferencesApi.getComputerUpgradeStatus(),
  })

  const upgradeStatus = upgradeStatusQuery.data
  const upgradeAvailable = upgradeStatus?.upgrade_available === true
  const upgradeDescription = upgradeStatusQuery.isLoading
    ? "正在检查可用升级。"
    : getComputerUpgradeDescription(upgradeStatus)

  const handleKey = (event: React.KeyboardEvent) => {
    if (event.key === "Enter") {
      event.preventDefault()
      onEnterPressed()
    }
    if (event.key === "Escape" && !isSavingConfig) {
      event.preventDefault()
      onEscPressed()
    }
  }

  return (
    <>
      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        <div className="space-y-2">
          <label
            htmlFor="backend-url-input"
            className="block text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]"
          >
            后端 URL
          </label>
          <input
            id="backend-url-input"
            type="url"
            autoComplete="off"
            spellCheck={false}
            value={backendUrlDraft}
            onChange={(event) => setBackendUrlDraft(event.target.value)}
            onKeyDown={handleKey}
            placeholder="http://localhost:8020"
            disabled={configLoading || isSavingConfig}
            className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))]"
          />
          <div className="text-xs text-[hsl(var(--muted-foreground))]">
            留空时使用当前站点地址
          </div>
        </div>

        <div className="space-y-2">
          <label
            htmlFor="browser-url-input"
            className="block text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]"
          >
            浏览器固定网址
          </label>
          <input
            id="browser-url-input"
            type="url"
            autoComplete="off"
            spellCheck={false}
            value={browserUrlDraft}
            onChange={(event) => setBrowserUrlDraft(event.target.value)}
            onKeyDown={handleKey}
            placeholder="https://example.com"
            disabled={configLoading || isSavingConfig}
            className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))]"
          />
          <div className="text-xs text-[hsl(var(--muted-foreground))]">
            开始聊天后，右侧预览区会自动出现这个网页标签
          </div>
        </div>

        <label className="flex items-center justify-between rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
          <span className="text-sm text-[hsl(var(--foreground))]">新会话默认使用记忆</span>
          <input
            type="checkbox"
            checked={memoryDefaultEnabled}
            onChange={(event) => setMemoryDefaultEnabled(event.target.checked)}
            disabled={configLoading || isSavingConfig}
            className="h-4 w-4 rounded border-[hsl(var(--border))]"
          />
        </label>
        {sessionId && (
          <label className="flex items-center justify-between rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
            <span className="text-sm text-[hsl(var(--foreground))]">当前会话使用记忆</span>
            <input
              type="checkbox"
              checked={currentSessionMemoryEnabled}
              onChange={(event) => setCurrentSessionMemoryEnabled(event.target.checked)}
              disabled={configLoading || isSavingConfig}
              className="h-4 w-4 rounded border-[hsl(var(--border))]"
            />
          </label>
        )}
        <div className="flex items-center justify-between gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
          <div className="min-w-0">
            <div className="text-sm text-[hsl(var(--foreground))]">后台会话管理</div>
            <div className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
              查看、进入和停止正在运行的会话。
            </div>
          </div>
          <button
            type="button"
            onClick={onOpenSessionManagement}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
          >
            <ExternalLink size={13} />
            打开
          </button>
        </div>
        <div className="flex items-center justify-between gap-3 rounded-lg border border-[hsl(var(--destructive))/0.35] bg-[hsl(var(--card))] px-3 py-2">
          <div className="min-w-0">
            <div className="text-sm text-[hsl(var(--foreground))]">重置持久环境</div>
            <div className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
              清空已装工具、登录状态和个人文件。
            </div>
          </div>
          <button
            type="button"
            onClick={onRequestResetComputer}
            disabled={configLoading || isSavingConfig || resettingComputer}
            className="shrink-0 rounded-md border border-[hsl(var(--destructive))/0.45] px-3 py-1.5 text-xs font-medium text-[hsl(var(--destructive))] transition-colors hover:bg-[hsl(var(--destructive))/0.08] disabled:cursor-not-allowed disabled:opacity-50"
          >
            重置
          </button>
        </div>
        <div className="flex items-center justify-between gap-3 rounded-lg border border-[hsl(var(--primary))/0.35] bg-[hsl(var(--card))] px-3 py-2">
          <div className="min-w-0">
            <div className="text-sm text-[hsl(var(--foreground))]">重启沙盒</div>
            <div className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
              中断正在运行的进程；保留个人文件和登录状态，当前镜像重启会保留已装工具，有新镜像时自动升级。
            </div>
          </div>
          <button
            type="button"
            onClick={onRequestRestartSandbox}
            disabled={configLoading || isSavingConfig || restartingSandbox}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[hsl(var(--primary))/0.45] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary))] transition-colors hover:bg-[hsl(var(--primary))/0.08] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {restartingSandbox ? <Loader2 size={13} className="animate-spin" /> : null}
            重启
          </button>
        </div>
        <div className="flex items-center justify-between gap-3 rounded-lg border border-[hsl(var(--primary))/0.35] bg-[hsl(var(--card))] px-3 py-2">
          <div className="min-w-0">
            <div className="text-sm text-[hsl(var(--foreground))]">升级系统</div>
            <div className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
              {upgradeDescription}
            </div>
          </div>
          <button
            type="button"
            onClick={() => onRequestUpgradeComputer(upgradeStatus?.target_version ?? null)}
            disabled={
              configLoading ||
              isSavingConfig ||
              upgradingComputer ||
              upgradeStatusQuery.isLoading ||
              !upgradeAvailable
            }
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[hsl(var(--primary))/0.45] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary))] transition-colors hover:bg-[hsl(var(--primary))/0.08] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {upgradingComputer ? <Loader2 size={13} className="animate-spin" /> : null}
            升级
          </button>
        </div>

      </div>

      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-3">
        <button
          type="button"
          onClick={onCancel}
          disabled={isSavingConfig}
          className="rounded-md px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
        >
          取消
        </button>
        <button
          type="button"
          onClick={onSave}
          disabled={configLoading || isSavingConfig}
          className="rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          保存
        </button>
      </div>
    </>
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

interface SystemInfoResponse {
  python_version: string
  platform: string
  architecture: string
  hostname: string
  git: Record<string, string>
  package_versions: Record<string, string>
  env_groups: Array<{
    group: string
    items: Array<{
      env_var: string
      value: unknown
      default: unknown
      remark: string
    }>
  }>
  startup_env: Record<string, string>
}

function formatSystemInfoText(info: SystemInfoResponse): string {
  const lines: string[] = []

  lines.push("=== 系统信息 ===")
  lines.push("")
  lines.push(`Python: ${info.python_version}`)
  lines.push(`平台: ${info.platform}`)
  lines.push(`主机名: ${info.hostname}`)
  if (info.git.commit) {
    lines.push(`Git Commit: ${info.git.commit}${info.git.commit_date ? ` (${info.git.commit_date})` : ""}`)
  }

  if (Object.keys(info.package_versions).length > 0) {
    lines.push("")
    lines.push("--- 依赖版本 ---")
    for (const [pkg, ver] of Object.entries(info.package_versions)) {
      lines.push(`${pkg}: ${ver}`)
    }
  }

  for (const group of info.env_groups) {
    lines.push("")
    lines.push(`--- ${group.group} ---`)
    for (const item of group.items) {
      const val = item.value === "" || item.value == null ? "(未设置)" : String(item.value)
      lines.push(`${item.env_var} = ${val}`)
    }
  }

  if (Object.keys(info.startup_env).length > 0) {
    lines.push("")
    lines.push("--- 启动环境变量 ---")
    for (const [key, val] of Object.entries(info.startup_env)) {
      lines.push(`${key} = ${val}`)
    }
  }

  lines.push("")
  lines.push("--- 前端信息 ---")
  lines.push(`User-Agent: ${navigator.userAgent}`)
  lines.push(`页面地址: ${window.location.origin}`)
  lines.push(`时间: ${new Date().toISOString()}`)

  return lines.join("\n")
}

function AdvancedPanel({
  isAdmin,
  onOpenModelService,
}: {
  isAdmin: boolean
  onOpenModelService: () => void
}) {
  const [copied, setCopied] = useState(false)
  const renderMode = useRenderModeStore((state) => state.renderMode)
  const setRenderMode = useRenderModeStore((state) => state.setRenderMode)

  const { data: systemInfo, isLoading } = useQuery<SystemInfoResponse>({
    queryKey: ["system-info"],
    queryFn: () => apiFetch<SystemInfoResponse>("/api/system-info"),
  })

  const handleCopy = useCallback(async () => {
    if (!systemInfo) return
    const text = formatSystemInfoText(systemInfo)
    await navigator.clipboard.writeText(text)
    setCopied(true)
    toast.success("系统信息已复制到剪贴板")
    setTimeout(() => setCopied(false), 2000)
  }, [systemInfo])

  const systemInfoText = systemInfo ? formatSystemInfoText(systemInfo) : ""

  return (
    <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
      <div className="space-y-2">
        <div className="text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]">
          显示模式
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {([
            {
              value: "developer" as const,
              title: "开发者",
              description: "按轮次查看实际进入模型的提示词块、上下文、工具调用和结果。",
            },
            {
              value: "normal" as const,
              title: "常规",
              description: "显示完整的聊天工作台，包括工具步骤、思考过程、计划和对话细节。",
            },
            {
              value: "lite" as const,
              title: "精简",
              description: "对话只显示消息文字、最终成果和推荐内容，更省电流畅。文件和浏览器仍可查看。",
            },
          ]).map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => setRenderMode(option.value)}
              aria-pressed={renderMode === option.value}
              className={`rounded-lg border px-3 py-2.5 text-left transition-colors ${
                renderMode === option.value
                  ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary)/0.08)]"
                  : "border-[hsl(var(--border))] bg-[hsl(var(--card))] hover:bg-[hsl(var(--accent))]"
              }`}
            >
              <div className="text-sm font-medium text-[hsl(var(--foreground))]">
                {option.title}
              </div>
              <div className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
                {option.description}
              </div>
            </button>
          ))}
        </div>
        <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
          选择会保存在当前浏览器；也可通过 URL 的 ?render_mode=developer、normal 或 lite 临时切换。
        </p>
      </div>

      {/* 工具 */}
      <div className="space-y-2">
        <div className="text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]">
          工具
        </div>
        {isAdmin ? (
          <div className="flex items-center justify-between rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <Bot size={16} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
              <div className="min-w-0">
                <div className="text-sm text-[hsl(var(--foreground))]">模型服务</div>
                <div className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">
                  配置模型服务连接、默认模型和能力
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenModelService}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
            >
              <ExternalLink size={13} />
              管理
            </button>
          </div>
        ) : null}
        {isAdmin ? <WebAccessCard /> : null}
        {isAdmin ? <AsrCard /> : null}
        {isAdmin ? <SentryCard /> : null}
        <div className="flex items-center justify-between rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
          <div className="min-w-0">
            <div className="text-sm text-[hsl(var(--foreground))]">LLM 观测面板</div>
            <div className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">
              查看模型调用的详细日志和性能数据
            </div>
          </div>
          <a
            href="/settings/llm-obs"
            target="_blank"
            rel="noreferrer"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
          >
            <ExternalLink size={13} />
            打开
          </a>
        </div>
      </div>

      {/* 浏览器插件 */}
      <div className="space-y-2">
        <div className="text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]">
          浏览器插件
        </div>
        <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
          <div className="flex items-center justify-between">
            <div className="min-w-0">
              <div className="text-sm text-[hsl(var(--foreground))]">Blade Browser Agent</div>
              <div className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">
                Chrome 浏览器插件，用于连接 Blade Agent
              </div>
            </div>
            <a
              href="/api/browser/extension.zip"
              download
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
            >
              <Download size={13} />
              下载
            </a>
          </div>
          <ol className="mt-3 list-inside list-decimal space-y-1 border-t border-[hsl(var(--border))] pt-3 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
            <li>下载并解压 zip 文件到任意文件夹</li>
            <li>
              打开 Chrome，地址栏输入{" "}
              <code className="rounded bg-[hsl(var(--muted))] px-1 py-0.5 font-mono text-[11px]">
                chrome://extensions
              </code>{" "}
              并回车
            </li>
            <li>打开右上角「开发者模式」开关</li>
            <li>点击「加载已解压的扩展程序」，选择解压的文件夹</li>
            <li>
              点击浏览器插件图标，找到 Blade Browser Agent，填入本站地址和 API Key 即可连接
            </li>
          </ol>
        </div>
      </div>

      {/* 系统信息 */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <div className="text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]">
            系统信息
          </div>
          <button
            type="button"
            onClick={handleCopy}
            disabled={isLoading || !systemInfo}
            className="inline-flex items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isLoading ? (
              <Loader2 size={13} className="animate-spin" />
            ) : copied ? (
              <Check size={13} />
            ) : (
              <Copy size={13} />
            )}
            {isLoading ? "加载中" : copied ? "已复制" : "复制"}
          </button>
        </div>
        <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
          {isLoading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 size={16} className="animate-spin text-[hsl(var(--muted-foreground))]" />
            </div>
          ) : (
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
              {systemInfoText}
            </pre>
          )}
        </div>
        <div className="text-xs text-[hsl(var(--muted-foreground))]">
          反馈问题时请附上以上信息，有助于排查原因
        </div>
      </div>
    </div>
  )
}
