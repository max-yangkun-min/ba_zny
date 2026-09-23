import { useConfigStore } from "@/stores/config-store"
import { copyToClipboard } from "@/lib/utils"
import {
  apiFetch,
  userPreferencesApi,
  useAuthStore,
} from "@/agent"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Check,
  Copy,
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
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import { useRenderModeStore } from "@/stores/render-mode-store"
import { HIDE_TODO_PREFERENCE_KEY, HIDE_TODO_QUERY_KEY } from "@/agent/hooks/use-todo-preference"
import {
  NAV_STORE_GROUP_PREFERENCE_KEY,
  NAV_STORE_GROUP_QUERY_KEY,
} from "@/agent/hooks/use-nav-store-group"
import {
  configureTaskNotifications,
  isSystemNotifySupported,
  requestSystemNotifyPermission,
  TASK_NOTIFY_PREF_KEY,
  TASK_NOTIFY_SYSTEM_PREF_KEY,
} from "@/agent/sockets/task-notification"

import { ApiKeysPanel } from "./ApiKeysPanel"
import { EnvBucketsPanel } from "./EnvBucketsPanel"
import { RuntimePanel } from "./RuntimePanel"
import { UserProfileSettingsPanel } from "./UserProfileSettingsPanel"

/** 「偏好」页里三个走服务端偏好的开关（见 preferenceStateRef）。 */
type PreferenceField = "memory" | "hideTodo" | "storeGroup" | "taskNotify" | "systemNotify"

interface PreferenceFieldState {
  /** 服务端读过一次（读成功才置位）。 */
  read: boolean
  /** 用户在这次打开里动过。 */
  touched: boolean
}

function freshPreferenceState(): Record<PreferenceField, PreferenceFieldState> {
  return {
    memory: { read: false, touched: false },
    hideTodo: { read: false, touched: false },
    storeGroup: { read: false, touched: false },
    taskNotify: { read: false, touched: false },
    systemNotify: { read: false, touched: false },
  }
}

export type SettingsTab =
  | "general"
  | "profile"
  | "runtime"
  | "env-buckets"
  | "api-keys"
  | "advanced"

interface SettingsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 打开目标 tab；变化时切过去并聚焦该 tab。 */
  tab?: SettingsTab
  /** 每次「连接电脑」都递增，用于在同一 tab 下也重新聚焦。 */
  focusNonce?: number
}

export function SettingsDialog({
  open,
  onOpenChange,
  tab: requestedTab,
  focusNonce,
}: SettingsDialogProps) {
  const browserUrl = useConfigStore((state) => state.browserUrl)
  const saveConfig = useConfigStore((state) => state.saveConfig)
  const configLoading = useConfigStore((state) => state.loading)
  const userId = useAuthStore((state) => state.user?.id ?? "")
  const [, navigate] = useLocation()
  const currentRenderMode = useRenderModeStore((state) => state.renderMode)
  const setRenderMode = useRenderModeStore((state) => state.setRenderMode)

  const [tab, setTab] = useState<SettingsTab>("general")
  const [browserUrlDraft, setBrowserUrlDraft] = useState("")
  const [memoryDefaultEnabled, setMemoryDefaultEnabled] = useState(true)
  const [hideTodo, setHideTodo] = useState(false)
  const [groupNavIntoStore, setGroupNavIntoStore] = useState(false)
  const [taskNotifyEnabled, setTaskNotifyEnabled] = useState(true)
  const [systemNotifyEnabled, setSystemNotifyEnabled] = useState(false)
  const [requestingSystemNotify, setRequestingSystemNotify] = useState(false)
  const [renderModeDraft, setRenderModeDraft] = useState(currentRenderMode)
  const [isSavingConfig, setIsSavingConfig] = useState(false)
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false)
  const [resettingComputer, setResettingComputer] = useState(false)
  const [restartSandboxConfirmOpen, setRestartSandboxConfirmOpen] = useState(false)
  const [restartingSandbox, setRestartingSandbox] = useState(false)
  const [upgradeConfirmOpen, setUpgradeConfirmOpen] = useState(false)
  const [upgradeTargetVersion, setUpgradeTargetVersion] = useState<string | null>(null)
  const queryClient = useQueryClient()
  const tabButtonRefs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({})
  // 表单里这三个偏好各自记两件事：
  //   read    —— 服务端读过一次（读成功才算）；
  //   touched —— 用户在这次打开里动过。
  // 保存时"读到过或动过"才写：读失败时界面上是默认值，写回去等于静默关掉用户的偏好。
  const preferenceStateRef = useRef<Record<PreferenceField, PreferenceFieldState>>(freshPreferenceState())
  // 宿主（SettingsDialogHost）首次打开后一直挂着这个组件，所以标记必须按"每次打开"
  // 归位：跨次留存的话，「改了 → 取消 → 再打开」会拿上次放弃的改动当基准——迟到的
  // 回填被 touched 挡住、保存又把那个值写回去。in-flight 的响应同样只认本次打开。
  const preferenceOpenSessionRef = useRef(0)
  const preferenceWasOpenRef = useRef(false)

  const markPreferenceTouched = (field: PreferenceField, value: boolean, apply: (next: boolean) => void) => {
    preferenceStateRef.current[field].touched = true
    apply(value)
  }

  const shouldSavePreference = (field: PreferenceField) => {
    const state = preferenceStateRef.current[field]
    return state.read || state.touched
  }

  // 外部入口（如「连接电脑」）指定 tab：弹窗首次打开、或已打开停在别的 tab 时，
  // 都要切过去并把焦点落到该 tab 的按钮上，键盘用户能直接继续操作。
  // biome-ignore lint/correctness/useExhaustiveDependencies: focusNonce 是有意的重聚焦触发信号，body 内不读取
  useEffect(() => {
    if (!open || !requestedTab) return
    setTab(requestedTab)
    // 关闭 Popover 时 radix 会把焦点还给触发按钮，晚一帧再抢回来。
    const frame = requestAnimationFrame(() => {
      tabButtonRefs.current[requestedTab]?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [open, requestedTab, focusNonce])

  useEffect(() => {
    if (!open) {
      preferenceWasOpenRef.current = false
      return
    }
    if (!preferenceWasOpenRef.current) {
      preferenceWasOpenRef.current = true
      preferenceOpenSessionRef.current += 1
      preferenceStateRef.current = freshPreferenceState()
    }
    const session = preferenceOpenSessionRef.current
    setBrowserUrlDraft(browserUrl)
    setRenderModeDraft(currentRenderMode)

    // 读一次服务端偏好填进表单。两件事都要防：
    //  · 读失败（或还没回来）时不留 read 标记，保存时就不写这一项——否则会把界面上
    //    那个默认值当成用户的设置写回去，等于静默关掉用户已经开着的偏好；
    //  · 读比用户操作慢时，迟到的那次回填不覆盖用户刚改的值。
    const load = (
      key: string,
      field: PreferenceField,
      apply: (value: string | null) => void,
    ) => {
      void userPreferencesApi
        .getUserPreference(key)
        .then((value) => {
          // 这次打开已经过去了（用户关了又开）：这次响应作废。
          if (session !== preferenceOpenSessionRef.current) return
          preferenceStateRef.current[field].read = true
          if (!preferenceStateRef.current[field].touched) apply(value)
        })
        .catch(() => {
          // 读不到就不标记 read：这一项保持"不知道"，保存时跳过。
        })
    }
    load("memory.enabled", "memory", (value) => setMemoryDefaultEnabled(value !== "false"))
    load(HIDE_TODO_PREFERENCE_KEY, "hideTodo", (value) => setHideTodo(value === "true"))
    load(NAV_STORE_GROUP_PREFERENCE_KEY, "storeGroup", (value) =>
      setGroupNavIntoStore(value === "true"),
    )
    load(TASK_NOTIFY_PREF_KEY, "taskNotify", (value) =>
      setTaskNotifyEnabled(value !== "false"),
    )
    load(TASK_NOTIFY_SYSTEM_PREF_KEY, "systemNotify", (value) =>
      setSystemNotifyEnabled(value === "true"),
    )
  }, [open, browserUrl, currentRenderMode])

  const handleSavePreferences = async () => {
    if (requestingSystemNotify) return
    setIsSavingConfig(true)
    try {
      await saveConfig({ browserUrl: browserUrlDraft.trim() })
      // 显示模式只写入浏览器本地状态，不应被服务端偏好保存失败阻塞。
      setRenderMode(renderModeDraft)

      // 只写"读到过的"或"用户动过的"：读失败时界面上显示的是默认值，写回去会把
      // 用户已经开着的偏好静默关掉。
      if (shouldSavePreference("memory")) {
        await userPreferencesApi.setUserPreference(
          "memory.enabled",
          memoryDefaultEnabled ? "true" : "false",
        )
      }
      if (shouldSavePreference("hideTodo")) {
        await userPreferencesApi.setUserPreference(
          HIDE_TODO_PREFERENCE_KEY,
          hideTodo ? "true" : "false",
        )
      }
      if (shouldSavePreference("storeGroup")) {
        await userPreferencesApi.setUserPreference(
          NAV_STORE_GROUP_PREFERENCE_KEY,
          groupNavIntoStore ? "true" : "false",
        )
      }
      if (shouldSavePreference("taskNotify")) {
        await userPreferencesApi.setUserPreference(
          TASK_NOTIFY_PREF_KEY,
          taskNotifyEnabled ? "true" : "false",
        )
        configureTaskNotifications({ enabled: taskNotifyEnabled })
      }
      if (shouldSavePreference("systemNotify")) {
        await userPreferencesApi.setUserPreference(
          TASK_NOTIFY_SYSTEM_PREF_KEY,
          systemNotifyEnabled ? "true" : "false",
        )
        configureTaskNotifications({ system: systemNotifyEnabled })
      }
      await queryClient.invalidateQueries({ queryKey: HIDE_TODO_QUERY_KEY })
      await queryClient.invalidateQueries({ queryKey: NAV_STORE_GROUP_QUERY_KEY })
      onOpenChange(false)
    } finally {
      setIsSavingConfig(false)
    }
  }

  const handleSystemNotifyChange = async (checked: boolean) => {
    if (!checked) {
      markPreferenceTouched("systemNotify", false, setSystemNotifyEnabled)
      return
    }
    if (requestingSystemNotify) return
    const session = preferenceOpenSessionRef.current
    setRequestingSystemNotify(true)
    try {
      const granted = await requestSystemNotifyPermission()
      if (!preferenceWasOpenRef.current || session !== preferenceOpenSessionRef.current) return
      if (granted) {
        markPreferenceTouched("systemNotify", true, setSystemNotifyEnabled)
      } else {
        toast.error("尚未获得通知权限。请重新开启，并在浏览器提示中点击“允许”。")
      }
    } finally {
      setRequestingSystemNotify(false)
    }
  }

  const handleResetComputer = async () => {
    if (resettingComputer) return
    setResettingComputer(true)
    try {
      await userPreferencesApi.resetComputer()
      await queryClient.invalidateQueries({ queryKey: ["computer-upgrade-status"] })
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
      toast.success("云电脑已重启，用户文件已保留；如已升级系统请重新登录浏览器")
      setRestartSandboxConfirmOpen(false)
    } catch (error) {
      toast.error(await getComputerActionErrorMessage(error, "重启云电脑失败"))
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

  return (
    <>
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen || isSavingConfig) return
        onOpenChange(false)
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex h-[min(640px,calc(100vh-2rem))] w-[min(880px,calc(100vw-2rem))] flex-col gap-0 overflow-hidden p-0"
      >
        <DialogDescription className="sr-only">管理应用设置、个人资料和电脑运行环境</DialogDescription>
        {/* Title bar */}
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-[hsl(var(--border))] px-4">
          <DialogTitle className="font-mono text-sm font-semibold text-[hsl(var(--foreground))]">
            设置
          </DialogTitle>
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
              label="偏好"
              active={tab === "general"}
              buttonRef={(element) => {
                tabButtonRefs.current.general = element
              }}
              onClick={() => setTab("general")}
            />
            <TabButton
              icon={<UserRound size={13} />}
              label="我的资料"
              active={tab === "profile"}
              buttonRef={(element) => {
                tabButtonRefs.current.profile = element
              }}
              onClick={() => setTab("profile")}
            />
            <TabButton
              icon={<Monitor size={13} />}
              label="设备与连接"
              active={tab === "runtime"}
              buttonRef={(element) => {
                tabButtonRefs.current.runtime = element
              }}
              onClick={() => setTab("runtime")}
            />
            <TabButton
              icon={<Variable size={13} />}
              label="环境变量"
              active={tab === "env-buckets"}
              buttonRef={(element) => {
                tabButtonRefs.current["env-buckets"] = element
              }}
              onClick={() => setTab("env-buckets")}
            />
            <TabButton
              icon={<KeyRound size={13} />}
              label="API Keys"
              active={tab === "api-keys"}
              buttonRef={(element) => {
                tabButtonRefs.current["api-keys"] = element
              }}
              onClick={() => setTab("api-keys")}
            />
            <TabButton
              icon={<Wrench size={13} />}
              label="关于"
              active={tab === "advanced"}
              buttonRef={(element) => {
                tabButtonRefs.current.advanced = element
              }}
              onClick={() => setTab("advanced")}
            />
          </nav>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {tab === "general" && (
              <GeneralPanel
                browserUrlDraft={browserUrlDraft}
                setBrowserUrlDraft={setBrowserUrlDraft}
                memoryDefaultEnabled={memoryDefaultEnabled}
                setMemoryDefaultEnabled={(value) =>
                  markPreferenceTouched("memory", value, setMemoryDefaultEnabled)
                }
                hideTodo={hideTodo}
                setHideTodo={(value) => markPreferenceTouched("hideTodo", value, setHideTodo)}
                groupNavIntoStore={groupNavIntoStore}
                setGroupNavIntoStore={(value) =>
                  markPreferenceTouched("storeGroup", value, setGroupNavIntoStore)
                }
                taskNotifyEnabled={taskNotifyEnabled}
                setTaskNotifyEnabled={(value) =>
                  markPreferenceTouched("taskNotify", value, setTaskNotifyEnabled)
                }
                systemNotifyEnabled={systemNotifyEnabled}
                requestingSystemNotify={requestingSystemNotify}
                onSystemNotifyChange={handleSystemNotifyChange}
                renderModeDraft={renderModeDraft}
                setRenderModeDraft={setRenderModeDraft}
                isSavingConfig={isSavingConfig}
                configLoading={configLoading}
                onSave={() => void handleSavePreferences()}
                onCancel={() => onOpenChange(false)}
                onEnterPressed={() => void handleSavePreferences()}
                onEscPressed={() => {
                  if (!isSavingConfig) onOpenChange(false)
                }}
              />
            )}
            {tab === "profile" && userId ? (
              <UserProfileSettingsPanel key={userId} userId={userId} />
            ) : null}
            {tab === "api-keys" && <ApiKeysPanel active={tab === "api-keys"} />}
            {tab === "env-buckets" && <EnvBucketsPanel active={tab === "env-buckets"} />}
            {tab === "runtime" && (
              <RuntimePanel>
                <ComputerMaintenancePanel
                  isSavingConfig={isSavingConfig}
                  resettingComputer={resettingComputer}
                  restartingSandbox={restartingSandbox}
                  upgradingComputer={upgradeMutation.isPending}
                  onRequestResetComputer={() => setResetConfirmOpen(true)}
                  onRequestRestartSandbox={() => setRestartSandboxConfirmOpen(true)}
                onRequestUpgradeComputer={(targetVersion) => {
                    setUpgradeTargetVersion(targetVersion)
                    setUpgradeConfirmOpen(true)
                  }}
                />
                <div className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2"><div><div className="text-sm">会话控制台</div><div className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">查看当前账号的运行会话</div></div><button type="button" onClick={() => { onOpenChange(false); navigate("/sessions") }} className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs"><ExternalLink size={13} />打开</button></div>
                <ConnectionPanel />
              </RuntimePanel>
            )}
            {tab === "advanced" && (
              <AdvancedPanel />
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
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
    </>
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
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel()
      }}
    >
      <DialogContent showCloseButton={false} className="w-full max-w-md gap-0 p-0">
        <DialogDescription className="sr-only">确认重置持久环境</DialogDescription>
        <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-5 py-4">
          <MonitorX size={16} className="text-[hsl(var(--destructive))]" />
          <DialogTitle className="text-sm font-semibold text-[hsl(var(--foreground))]">
            重置持久环境
          </DialogTitle>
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
      </DialogContent>
    </Dialog>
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
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel()
      }}
    >
      <DialogContent showCloseButton={false} className="w-full max-w-md gap-0 p-0">
        <DialogDescription className="sr-only">确认升级云电脑系统</DialogDescription>
        <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-5 py-4">
          <Settings size={16} className="text-[hsl(var(--primary))]" />
          <DialogTitle className="text-sm font-semibold text-[hsl(var(--foreground))]">
            升级系统
          </DialogTitle>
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
      </DialogContent>
    </Dialog>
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
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel()
      }}
    >
      <DialogContent showCloseButton={false} className="w-full max-w-md gap-0 p-0">
        <DialogDescription className="sr-only">确认重启云电脑</DialogDescription>
        <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-5 py-4">
          <RotateCcw size={16} className="text-[hsl(var(--primary))]" />
          <DialogTitle className="text-sm font-semibold text-[hsl(var(--foreground))]">重启云电脑</DialogTitle>
        </div>
        <div className="space-y-2 px-5 py-4 text-sm leading-6 text-[hsl(var(--foreground))]">
          <p>重启会中断正在运行的进程；如果有可用的系统更新，会自动使用新版本。</p>
          <p>用户文件和产品登录状态会保留；重启当前镜像时已安装工具也会保留。</p>
          <p>如果切换到更新的镜像，写在旧容器层里的系统级软件需要重新安装。</p>
          <p>浏览器登录态默认不持久化；切换到更新镜像后需要重新登录。</p>
          <p>确定重启云电脑吗？</p>
        </div>
        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button type="button" onClick={onCancel} disabled={restarting} className="rounded-md px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50">取消</button>
          <button type="button" onClick={onConfirm} disabled={restarting} className="inline-flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-colors hover:opacity-90 disabled:opacity-50">
            {restarting ? <Loader2 size={13} className="animate-spin" /> : null}
            确认重启
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function TabButton({
  icon,
  label,
  active,
  onClick,
  buttonRef,
}: {
  icon: React.ReactNode
  label: string
  active: boolean
  onClick: () => void
  buttonRef?: (element: HTMLButtonElement | null) => void
}) {
  return (
    <button
      type="button"
      ref={buttonRef}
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
  browserUrlDraft: string
  setBrowserUrlDraft: (value: string) => void
  memoryDefaultEnabled: boolean
  setMemoryDefaultEnabled: (value: boolean) => void
  hideTodo: boolean
  setHideTodo: (value: boolean) => void
  groupNavIntoStore: boolean
  setGroupNavIntoStore: (value: boolean) => void
  taskNotifyEnabled: boolean
  setTaskNotifyEnabled: (value: boolean) => void
  requestingSystemNotify: boolean
  systemNotifyEnabled: boolean
  onSystemNotifyChange: (checked: boolean) => void
  renderModeDraft: "developer" | "normal" | "lite"
  setRenderModeDraft: (value: "developer" | "normal" | "lite") => void
  isSavingConfig: boolean
  configLoading: boolean
  onSave: () => void
  onCancel: () => void
  onEnterPressed: () => void
  onEscPressed: () => void
}

function GeneralPanel(props: GeneralPanelProps) {
  const {
    browserUrlDraft,
    setBrowserUrlDraft,
    memoryDefaultEnabled,
    setMemoryDefaultEnabled,
    hideTodo,
    setHideTodo,
    groupNavIntoStore,
    setGroupNavIntoStore,
    taskNotifyEnabled,
    setTaskNotifyEnabled,
    requestingSystemNotify,
    systemNotifyEnabled,
    onSystemNotifyChange,
    renderModeDraft,
    setRenderModeDraft,
    isSavingConfig,
    configLoading,
    onSave,
    onCancel,
    onEnterPressed,
    onEscPressed,
  } = props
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

        <label className="flex items-start justify-between gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
          <span>
            <span className="block text-sm text-[hsl(var(--foreground))]">关闭 todo 功能</span>
            <span className="mt-0.5 block text-xs leading-5 text-[hsl(var(--muted-foreground))]">
              关闭后将同时隐藏任务进度，并让智能体不再使用待办工具。
            </span>
          </span>
          <input
            type="checkbox"
            checked={hideTodo}
            onChange={(event) => setHideTodo(event.target.checked)}
            disabled={configLoading || isSavingConfig}
            className="mt-0.5 h-4 w-4 shrink-0 rounded border-[hsl(var(--border))]"
          />
        </label>
        <label className="flex items-start justify-between gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
          <span>
            <span className="block text-sm text-[hsl(var(--foreground))]">
              用「商店」收纳技能、知识库和应用市场
            </span>
            <span className="mt-0.5 block text-xs leading-5 text-[hsl(var(--muted-foreground))]">
              开启后，左侧导航里这三项会合成一个「商店」，鼠标移上去展开选择。
            </span>
          </span>
          <input
            type="checkbox"
            checked={groupNavIntoStore}
            onChange={(event) => setGroupNavIntoStore(event.target.checked)}
            disabled={configLoading || isSavingConfig}
            className="mt-0.5 h-4 w-4 shrink-0 rounded border-[hsl(var(--border))]"
          />
        </label>
        <TaskNotifySettings
          taskNotifyEnabled={taskNotifyEnabled}
          setTaskNotifyEnabled={setTaskNotifyEnabled}
          systemNotifyEnabled={systemNotifyEnabled}
          requestingSystemNotify={requestingSystemNotify}
          onSystemNotifyChange={onSystemNotifyChange}
          disabled={configLoading || isSavingConfig}
        />
        <DisplayModeSettings renderMode={renderModeDraft} setRenderMode={setRenderModeDraft} />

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
          disabled={configLoading || isSavingConfig || requestingSystemNotify}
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

function DisplayModeSettings({
  renderMode,
  setRenderMode,
}: {
  renderMode: "developer" | "normal" | "lite"
  setRenderMode: (mode: "developer" | "normal" | "lite") => void
}) {
  const options = [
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
      description: "只显示消息文字、最终成果和推荐内容，更省电流畅。文件和浏览器仍可查看。",
    },
  ]

  return (
    <div className="space-y-2">
      <div className="text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]">
        显示模式
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map((option) => (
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
        选择会保存在当前浏览器。
      </p>
    </div>
  )
}

function TaskNotifySettings({
  taskNotifyEnabled,
  setTaskNotifyEnabled,
  requestingSystemNotify,
  systemNotifyEnabled,
  onSystemNotifyChange,
  disabled,
}: {
  taskNotifyEnabled: boolean
  setTaskNotifyEnabled: (value: boolean) => void
  requestingSystemNotify: boolean
  systemNotifyEnabled: boolean
  onSystemNotifyChange: (checked: boolean) => void
  disabled: boolean
}) {
  const systemSupported = isSystemNotifySupported()
  const systemDenied =
    systemSupported && typeof Notification !== "undefined" && Notification.permission === "denied"
  const systemHint = !systemSupported
    ? "当前页面不是 HTTPS，浏览器不提供系统级通知；站内提醒不受影响。"
    : systemDenied
      ? "浏览器已拒绝通知权限，请在浏览器地址栏的站点设置中重新允许。"
      : "页面在后台时弹出浏览器系统通知，点击可直接回到会话。"
  return (
    <div className="space-y-2">
      <div className="text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]">
        任务提醒
      </div>
      <label className="flex items-start justify-between gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
        <span>
          <span className="block text-sm text-[hsl(var(--foreground))]">任务完成时提醒我</span>
          <span className="mt-0.5 block text-xs leading-5 text-[hsl(var(--muted-foreground))]">
            仅在任务完成或等待你回复时提醒；后台任务的进度和完成状态不提醒。
          </span>
        </span>
        <input
          type="checkbox"
          checked={taskNotifyEnabled}
          onChange={(event) => setTaskNotifyEnabled(event.target.checked)}
          disabled={disabled}
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-[hsl(var(--border))]"
        />
      </label>
      <label className="flex items-start justify-between gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
        <span>
          <span className="block text-sm text-[hsl(var(--foreground))]">使用系统级通知</span>
          <span className="mt-0.5 block text-xs leading-5 text-[hsl(var(--muted-foreground))]">
            {systemHint}
          </span>
          <span aria-live="polite" className="mt-1 block text-xs leading-5 text-[hsl(var(--primary))]">
            {requestingSystemNotify ? (
              <span className="inline-flex items-start gap-1.5">
                <Loader2 size={14} aria-hidden="true" className="mt-0.5 shrink-0 motion-safe:animate-spin" />
                正在等待通知授权…请在 Chrome 等浏览器弹出的通知权限提示中点击“允许”。若未看到弹窗，请查看地址栏旁的通知图标。
              </span>
            ) : null}
          </span>
        </span>
        <input
          type="checkbox"
          checked={systemNotifyEnabled && systemSupported && Notification.permission === "granted"}
          onChange={(event) => onSystemNotifyChange(event.target.checked)}
          aria-busy={requestingSystemNotify}
          disabled={disabled || requestingSystemNotify || !systemSupported || systemDenied}
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-[hsl(var(--border))]"
        />
      </label>
    </div>
  )
}

function ComputerMaintenancePanel({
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
    queryKey: ["computer-upgrade-status"],
    queryFn: () => userPreferencesApi.getComputerUpgradeStatus(),
  })
  const upgradeStatus = upgradeStatusQuery.data
  const upgradeDescription = upgradeStatusQuery.isLoading
    ? "正在检查可用升级。"
    : getComputerUpgradeDescription(upgradeStatus)

  return (
    <div className="space-y-2">
      <div className="text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]">
        云电脑维护
      </div>
      <div className="flex items-center justify-between gap-3 rounded-lg border border-[hsl(var(--primary))/0.35] bg-[hsl(var(--card))] px-3 py-2">
        <div className="min-w-0">
          <div className="text-sm text-[hsl(var(--foreground))]">重启云电脑</div>
          <div className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
            中断正在运行的进程；保留个人文件和登录状态，有新镜像时自动升级。
          </div>
        </div>
        <button
          type="button"
          onClick={onRequestRestartSandbox}
          disabled={isSavingConfig || restartingSandbox}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[hsl(var(--primary))/0.45] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary))] transition-colors hover:bg-[hsl(var(--primary))/0.08] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {restartingSandbox ? <Loader2 size={13} className="animate-spin" /> : null}
          重启
        </button>
      </div>
      <div className="flex items-center justify-between gap-3 rounded-lg border border-[hsl(var(--primary))/0.35] bg-[hsl(var(--card))] px-3 py-2">
        <div className="min-w-0">
          <div className="text-sm text-[hsl(var(--foreground))]">升级云电脑</div>
          <div className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
            {upgradeDescription}
          </div>
        </div>
        <button
          type="button"
          onClick={() => onRequestUpgradeComputer(upgradeStatus?.target_version ?? null)}
          disabled={
            isSavingConfig ||
            upgradingComputer ||
            upgradeStatusQuery.isLoading ||
            upgradeStatus?.upgrade_available !== true
          }
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[hsl(var(--primary))/0.45] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary))] transition-colors hover:bg-[hsl(var(--primary))/0.08] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {upgradingComputer ? <Loader2 size={13} className="animate-spin" /> : null}
          升级
        </button>
      </div>
      <div className="flex items-center justify-between gap-3 rounded-lg border border-[hsl(var(--destructive))/0.35] bg-[hsl(var(--card))] px-3 py-2">
        <div className="min-w-0">
          <div className="text-sm text-[hsl(var(--foreground))]">重置云电脑</div>
          <div className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
            清空已装工具、登录状态和个人文件，此操作无法恢复。
          </div>
        </div>
        <button
          type="button"
          onClick={onRequestResetComputer}
          disabled={isSavingConfig || resettingComputer}
          className="shrink-0 rounded-md border border-[hsl(var(--destructive))/0.45] px-3 py-1.5 text-xs font-medium text-[hsl(var(--destructive))] transition-colors hover:bg-[hsl(var(--destructive))/0.08] disabled:cursor-not-allowed disabled:opacity-50"
        >
          重置
        </button>
      </div>
    </div>
  )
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

function ConnectionPanel() {
  return (
    <div className="mt-4 space-y-3">
      <div className="text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]">服务连接与浏览器</div>
      <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-sm">Blade Browser Agent</div>
            <div className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">连接并操作你的浏览器</div>
          </div>
          <a href="/api/browser/extension.zip" download className="shrink-0 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs">下载插件</a>
        </div>
        <div className="mt-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
          下载后解压，在 Chrome 打开 <code>chrome://extensions</code>，开启“开发者模式”，选择“加载已解压的扩展程序”，再在插件中填入本站地址和 API key。
        </div>
      </div>
    </div>
  )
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

function AdvancedPanel() {
  const [copied, setCopied] = useState(false)
  const isAdmin = useAuthStore((state) => Boolean(state.user?.is_admin))

  const { data: systemInfo, isLoading } = useQuery<SystemInfoResponse>({
    queryKey: ["system-info"],
    queryFn: () => apiFetch<SystemInfoResponse>("/api/system-info"),
  })

  const handleCopy = useCallback(async () => {
    if (!systemInfo) return
    const text = formatSystemInfoText(systemInfo)
    if (!(await copyToClipboard(text))) return
    setCopied(true)
    toast.success("系统信息已复制到剪贴板")
    setTimeout(() => setCopied(false), 2000)
  }, [systemInfo])

  const systemInfoText = systemInfo ? formatSystemInfoText(systemInfo) : ""

  return (
    <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
      {/* 工具 */}
      <div className="space-y-2">
        <div className="text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]">
          工具
        </div>
        {isAdmin ? <div className="flex items-center justify-between rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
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
        </div> : null}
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
