import { useConfigStore } from "@/stores/config-store"
import { startupPreferencesApi, userPreferencesApi, useAuthStore } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { Button } from "@blade-hq/ui/composites/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import { useQueryClient } from "@tanstack/react-query"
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
import { lazy, Suspense, useEffect, useRef, useState } from "react"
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

import { PersonalModelsPanel } from "./PersonalModelsPanel"
import { ApiKeysPanel } from "./ApiKeysPanel"
import { EnvBucketsPanel } from "./EnvBucketsPanel"
import { RuntimePanel } from "./RuntimePanel"
import { AdvancedPanel } from "./SettingsAboutPanel"
import {
  ConnectionPanel,
} from "./SettingsComputerPanels"
import { GeneralPanel } from "./SettingsGeneralPanel"
import { UserProfileSettingsPanel } from "./UserProfileSettingsPanel"

const PackSettingsPanel = lazy(() => import("./PackSettingsPanel").then((m) => ({ default: m.PackSettingsPanel })))

type PreferenceField = "memory" | "hideTodo" | "storeGroup" | "taskNotify" | "systemNotify"

interface PreferenceFieldState {
  read: boolean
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
  | "packs"
  | "general"
  | "profile"
  | "runtime"
  | "env-buckets"
  | "api-keys"
  | "personal-models"
  | "advanced"

const SETTINGS_TABS: ReadonlyArray<{ value: SettingsTab; label: string; icon: LucideIcon }> = [
  { value: "packs", label: "我的百变", icon: Settings },
  { value: "general", label: "偏好", icon: Settings },
  { value: "profile", label: "我的资料", icon: UserRound },
  { value: "runtime", label: "设备与连接", icon: Monitor },
  { value: "env-buckets", label: "环境变量", icon: Variable },
  { value: "personal-models", label: "我的模型", icon: Settings },
  { value: "api-keys", label: "API 密钥", icon: KeyRound },
  { value: "advanced", label: "关于", icon: Wrench },
]

const TAB_CONTENT_CLASS = "flex min-h-0 flex-1 flex-col overflow-hidden"
const developerTabs = new Set<SettingsTab>(["env-buckets", "api-keys"])

interface SettingsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  tab?: SettingsTab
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
  const currentShowComposerStats = useRenderModeStore((state) => Boolean(state.showComposerStats))
  const setShowComposerStats = useRenderModeStore((state) => state.setShowComposerStats)
  const currentShowBuiltinSkills = useRenderModeStore((state) => Boolean(state.showBuiltinSkills))
  const setShowBuiltinSkills = useRenderModeStore((state) => state.setShowBuiltinSkills)

  const [tab, setTab] = useState<SettingsTab>("general")
  const [developerSettingsOpen, setDeveloperSettingsOpen] = useState(false)
  const [browserUrlDraft, setBrowserUrlDraft] = useState("")
  const [memoryDefaultEnabled, setMemoryDefaultEnabled] = useState(true)
  const [hideTodo, setHideTodo] = useState(false)
  const [groupNavIntoStore, setGroupNavIntoStore] = useState(false)
  const [taskNotifyEnabled, setTaskNotifyEnabled] = useState(true)
  const [systemNotifyEnabled, setSystemNotifyEnabled] = useState(false)
  const [requestingSystemNotify, setRequestingSystemNotify] = useState(false)
  const [showComposerStatsDraft, setShowComposerStatsDraft] = useState(currentShowComposerStats)
  const [showBuiltinSkillsDraft, setShowBuiltinSkillsDraft] = useState(currentShowBuiltinSkills)
  const [isSavingConfig, setIsSavingConfig] = useState(false)
  const queryClient = useQueryClient()
  const tabTriggerRefs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({})
  const preferenceStateRef = useRef<Record<PreferenceField, PreferenceFieldState>>(freshPreferenceState())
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: focusNonce 是有意的重聚焦触发信号，body 内不读取
  useEffect(() => {
    if (!open || !requestedTab) return
    setTab(requestedTab)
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
    setShowComposerStatsDraft(currentShowComposerStats)
    setShowBuiltinSkillsDraft(currentShowBuiltinSkills)

    const settle = (
      field: PreferenceField,
      read: Promise<string | null>,
      apply: (value: string | null) => void,
    ) => {
      void read
        .then((value) => {
          if (session !== preferenceOpenSessionRef.current) return
          preferenceStateRef.current[field].read = true
          if (!preferenceStateRef.current[field].touched) apply(value)
        })
        .catch(() => {
        })
    }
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
  }, [open, browserUrl, currentShowComposerStats, currentShowBuiltinSkills, queryClient])

  const handleSavePreferences = async () => {
    if (requestingSystemNotify) return
    setIsSavingConfig(true)
    try {
      await saveConfig({ browserUrl: browserUrlDraft.trim() })
      setShowComposerStats?.(showComposerStatsDraft)
      setShowBuiltinSkills?.(showBuiltinSkillsDraft)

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
        className="settings-scroll-quiet flex h-[min(640px,calc(100vh-2rem))] w-[min(880px,calc(100vw-2rem))] flex-col gap-0 overflow-hidden p-0"
      >
        <DialogDescription className="sr-only">管理应用设置、个人资料和电脑运行环境</DialogDescription>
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
            {SETTINGS_TABS.filter(({ value }) => !developerTabs.has(value)).map(({ value, label, icon: Icon }) => (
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
            <details
              open={developerSettingsOpen || developerTabs.has(tab)}
              onToggle={(event) => setDeveloperSettingsOpen(event.currentTarget.open)}
              className="shrink-0 px-3 py-2 text-xs text-muted-foreground"
            >
              <summary className="cursor-pointer">高级设置</summary>
              <div className="mt-1 flex gap-0.5 sm:flex-col">
                {SETTINGS_TABS.filter(({ value }) => developerTabs.has(value)).map(({ value, label, icon: Icon }) => (
                  <TabsTrigger
                    key={value}
                    value={value}
                    ref={(element) => { tabTriggerRefs.current[value] = element }}
                    className="flex items-center gap-2 rounded-md px-2 py-2 hover:bg-accent data-[state=active]:bg-accent"
                  >
                    <Icon size={13} />
                    {label}
                  </TabsTrigger>
                ))}
              </div>
            </details>
          </TabsList>

          <TabsContent value="packs" className={TAB_CONTENT_CLASS}>
            <Suspense fallback={<p className="p-5">正在加载...</p>}>{tab === "packs" ? <PackSettingsPanel /> : null}</Suspense>
          </TabsContent>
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
              showComposerStatsDraft={showComposerStatsDraft}
              setShowComposerStatsDraft={setShowComposerStatsDraft}
              showBuiltinSkillsDraft={showBuiltinSkillsDraft}
              setShowBuiltinSkillsDraft={setShowBuiltinSkillsDraft}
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
          <TabsContent value="personal-models" className={TAB_CONTENT_CLASS}>
            {userId ? <PersonalModelsPanel key={userId} userId={userId} /> : null}
          </TabsContent>
          <TabsContent value="api-keys" className={TAB_CONTENT_CLASS}>
            <ApiKeysPanel active />
          </TabsContent>
          <TabsContent value="env-buckets" className={TAB_CONTENT_CLASS}>
            <EnvBucketsPanel active />
          </TabsContent>
          <TabsContent value="runtime" className={TAB_CONTENT_CLASS}>
            <RuntimePanel>
              <div className="rounded-lg border border-border bg-card px-3 py-2 text-sm text-muted-foreground">
                云电脑重启、重置和升级请到 Blade OS 的沙盒管理操作。
              </div>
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
    </>
  )
}
