import { useConfigStore } from "@/stores/config-store"
import {
  sessionsApi,
  userPreferencesApi,
  useSessionStore,
} from "@blade-hq/agent-kit/react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { KeyRound, Loader2, MonitorX, Settings, Variable, Wrench, X } from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"

import { ApiKeysPanel } from "./ApiKeysPanel"
import { EnvBucketsPanel } from "./EnvBucketsPanel"

export type SettingsTab = "general" | "api-keys" | "env-buckets" | "advanced"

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

  const [tab, setTab] = useState<SettingsTab>("general")
  const [backendUrlDraft, setBackendUrlDraft] = useState("")
  const [browserUrlDraft, setBrowserUrlDraft] = useState("")
  const [memoryDefaultEnabled, setMemoryDefaultEnabled] = useState(true)
  const [currentSessionMemoryEnabled, setCurrentSessionMemoryEnabled] = useState(true)
  const [isSavingConfig, setIsSavingConfig] = useState(false)
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false)
  const [resettingComputer, setResettingComputer] = useState(false)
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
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
        <div className="flex flex-1 overflow-hidden">
          <nav className="flex w-44 shrink-0 flex-col gap-0.5 border-r border-[hsl(var(--border))] bg-[hsl(var(--card))] p-2">
            <TabButton
              icon={<Settings size={13} />}
              label="通用"
              active={tab === "general"}
              onClick={() => setTab("general")}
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
          </nav>

          <div className="flex flex-1 flex-col overflow-hidden">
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
                upgradingComputer={upgradeMutation.isPending}
                onSave={() => void handleSaveConfig()}
                onCancel={() => onOpenChange(false)}
                onRequestResetComputer={() => setResetConfirmOpen(true)}
                onRequestUpgradeComputer={(targetVersion) => {
                  setUpgradeTargetVersion(targetVersion)
                  setUpgradeConfirmOpen(true)
                }}
                onEnterPressed={() => void handleSaveConfig()}
                onEscPressed={() => {
                  if (!isSavingConfig) onOpenChange(false)
                }}
              />
            )}
            {tab === "api-keys" && <ApiKeysPanel active={tab === "api-keys"} />}
            {tab === "env-buckets" && <EnvBucketsPanel active={tab === "env-buckets"} />}
            {tab === "advanced" && <AdvancedPanel />}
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
      className={`flex items-center gap-2 rounded-md px-3 py-2 text-xs font-medium transition-colors ${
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
  upgradingComputer: boolean
  onSave: () => void
  onCancel: () => void
  onRequestResetComputer: () => void
  onRequestUpgradeComputer: (targetVersion: string | null) => void
  onEnterPressed: () => void
  onEscPressed: () => void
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
    upgradingComputer,
    onSave,
    onCancel,
    onRequestResetComputer,
    onRequestUpgradeComputer,
    onEnterPressed,
    onEscPressed,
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

function AdvancedPanel() {
  return (
    <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
      <a
        href="/settings/llm-obs"
        target="_blank"
        rel="noreferrer"
        className="inline-block text-sm text-[hsl(var(--primary))] hover:underline"
      >
        LLM 观测面板
      </a>
      <div>
        <a
          href="/api/browser/extension.zip"
          download
          className="inline-block text-sm text-[hsl(var(--primary))] hover:underline"
        >
          下载浏览器插件
        </a>
        <ol className="mt-2 list-inside list-decimal space-y-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
          <li>点击上方链接下载 zip 文件，解压到任意文件夹</li>
          <li>
            打开 Chrome 浏览器，在地址栏输入{" "}
            <code className="rounded bg-[hsl(var(--muted))] px-1 py-0.5 font-mono text-[11px]">
              chrome://extensions
            </code>{" "}
            并回车
          </li>
          <li>打开页面右上角的「开发者模式」开关</li>
          <li>点击左上角出现的「加载已解压的扩展程序」按钮，选择刚才解压的文件夹</li>
          <li>
            点击浏览器右上角的插件图标（拼图形状），找到 Blade Browser
            Agent，填入本站地址和 API Key 即可连接
          </li>
        </ol>
      </div>
    </div>
  )
}
