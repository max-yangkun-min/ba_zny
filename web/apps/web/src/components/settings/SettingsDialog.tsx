import { useConfigStore } from "@/stores/config-store"
import { startupPreferencesApi, userPreferencesApi, useAuthStore } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { Button } from "@blade-hq/ui/composites/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import {
  ExternalLink,
  KeyRound,
  Monitor,
  Settings,
  UserRound,
  Variable,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import { useRenderModeStore } from "@/stores/render-mode-store"
import { HIDE_TODO_PREFERENCE_KEY } from "@/agent/hooks/use-todo-preference"
import { NAV_STORE_GROUP_PREFERENCE_KEY } from "@/agent/hooks/use-nav-store-group"
import {
  configureTaskNotifications,
  requestSystemNotifyPermission,
  TASK_NOTIFY_PREF_KEY,
  TASK_NOTIFY_SYSTEM_PREF_KEY,
} from "@/agent/sockets/task-notification"

import { ApiKeysPanel } from "./ApiKeysPanel"
import { EnvBucketsPanel } from "./EnvBucketsPanel"
import { RuntimePanel } from "./RuntimePanel"
import { AdvancedPanel } from "./SettingsAboutPanel"
import {
  ComputerMaintenancePanel,
  ConnectionPanel,
  getComputerActionErrorMessage,
  getResetComputerErrorMessage,
  ResetComputerConfirmDialog,
  RestartSandboxConfirmDialog,
  UpgradeComputerConfirmDialog,
} from "./SettingsComputerPanels"
import { GeneralPanel } from "./SettingsGeneralPanel"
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

const SETTINGS_TABS: ReadonlyArray<{ value: SettingsTab; label: string; icon: LucideIcon }> = [
  { value: "general", label: "偏好", icon: Settings },
  { value: "profile", label: "我的资料", icon: UserRound },
  { value: "runtime", label: "设备与连接", icon: Monitor },
  { value: "env-buckets", label: "环境变量", icon: Variable },
  { value: "api-keys", label: "API Keys", icon: KeyRound },
  { value: "advanced", label: "关于", icon: Wrench },
]

/** 右侧内容区：每个页签只挂载当前那一个，外层容器与原来的单个容器同样式。 */
const TAB_CONTENT_CLASS = "flex min-h-0 flex-1 flex-col overflow-hidden"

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
  const tabTriggerRefs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({})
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
      tabTriggerRefs.current[requestedTab]?.focus({ preventScroll: true })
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
    const settle = (
      field: PreferenceField,
      read: Promise<string | null>,
      apply: (value: string | null) => void,
    ) => {
      void read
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
    // 四项在启动偏好的批量缓存里（冷启动已经读过），缓存新鲜时打开设置不再发请求；
    // 批量请求失败时四项一起按"读不到"处理。memory.enabled 不在启动批量里，单独一份缓存。
    const startup = queryClient.fetchQuery(startupPreferencesApi.startupPreferencesQueryOptions)
    const startupValue = (key: string) => startup.then((values) => values[key] ?? null)
    settle(
      "memory",
      queryClient.fetchQuery({
        queryKey: queryKeys.settings.memoryPreference,
        queryFn: () => userPreferencesApi.getUserPreference("memory.enabled"),
      }),
      (value) => setMemoryDefaultEnabled(value !== "false"),
    )
    settle("hideTodo", startupValue(HIDE_TODO_PREFERENCE_KEY), (value) =>
      setHideTodo(value === "true"),
    )
    settle("storeGroup", startupValue(NAV_STORE_GROUP_PREFERENCE_KEY), (value) =>
      setGroupNavIntoStore(value === "true"),
    )
    settle("taskNotify", startupValue(TASK_NOTIFY_PREF_KEY), (value) =>
      setTaskNotifyEnabled(value !== "false"),
    )
    settle("systemNotify", startupValue(TASK_NOTIFY_SYSTEM_PREF_KEY), (value) =>
      setSystemNotifyEnabled(value === "true"),
    )
  }, [open, browserUrl, currentRenderMode, queryClient])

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
        const memoryValue = memoryDefaultEnabled ? "true" : "false"
        await userPreferencesApi.setUserPreference("memory.enabled", memoryValue)
        queryClient.setQueryData(queryKeys.settings.memoryPreference, memoryValue)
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
      await queryClient.invalidateQueries({
        queryKey: startupPreferencesApi.startupPreferencesQueryKey,
      })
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
      await queryClient.invalidateQueries({ queryKey: queryKeys.computers.upgradeStatus })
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
      await queryClient.invalidateQueries({ queryKey: queryKeys.computers.upgradeStatus })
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
      await queryClient.invalidateQueries({ queryKey: queryKeys.computers.upgradeStatus })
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
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-4">
          <DialogTitle className="font-mono text-sm font-semibold text-foreground">
            设置
          </DialogTitle>
          <Button
            type="button"
            onClick={() => onOpenChange(false)}
            disabled={isSavingConfig}
            className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            aria-label="关闭设置弹窗"
          >
            <X size={14} />
          </Button>
        </div>

        {/* Body: left tabs + right panel。
            方向键按竖排（sm 以上的主要布局）处理：窄屏时页签横排滚动，多为触屏，不影响点选。 */}
        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value as SettingsTab)}
          orientation="vertical"
          className="flex flex-1 flex-col overflow-hidden sm:flex-row"
        >
          <TabsList
            aria-label="设置分类"
            className="flex w-full shrink-0 gap-0.5 overflow-x-auto border-b border-border bg-card p-2 sm:w-44 sm:flex-col sm:overflow-x-visible sm:border-b-0 sm:border-r"
          >
            {SETTINGS_TABS.map(({ value, label, icon: Icon }) => (
              <TabsTrigger
                key={value}
                value={value}
                ref={(element) => {
                  tabTriggerRefs.current[value] = element
                }}
                className={`flex shrink-0 items-center gap-2 rounded-md px-3 py-2 text-xs font-medium transition-colors ${
                  tab === value
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon size={13} />
                {label}
              </TabsTrigger>
            ))}
          </TabsList>

          <TabsContent value="general" className={TAB_CONTENT_CLASS}>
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
            />
          </TabsContent>
          <TabsContent value="profile" className={TAB_CONTENT_CLASS}>
            {userId ? <UserProfileSettingsPanel key={userId} userId={userId} /> : null}
          </TabsContent>
          <TabsContent value="api-keys" className={TAB_CONTENT_CLASS}>
            <ApiKeysPanel active />
          </TabsContent>
          <TabsContent value="env-buckets" className={TAB_CONTENT_CLASS}>
            <EnvBucketsPanel active />
          </TabsContent>
          <TabsContent value="runtime" className={TAB_CONTENT_CLASS}>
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
              <div className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2"><div><div className="text-sm">会话控制台</div><div className="mt-0.5 text-xs text-muted-foreground">查看当前账号的运行会话</div></div><Button type="button" onClick={() => { onOpenChange(false); navigate("/sessions") }} className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs"><ExternalLink size={13} />打开</Button></div>
              <ConnectionPanel />
            </RuntimePanel>
          </TabsContent>
          <TabsContent value="advanced" className={TAB_CONTENT_CLASS}>
            <AdvancedPanel />
          </TabsContent>
        </Tabs>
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
