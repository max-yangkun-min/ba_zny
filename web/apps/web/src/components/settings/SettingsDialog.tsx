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
import { lazy, Suspense, useEffect, useRef, useState, useTransition, type ReactNode } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import { useRenderModeStore } from "@/stores/render-mode-store"
import { HIDE_TODO_PREFERENCE_KEY } from "@/agent/hooks/use-todo-preference"
import {
  configureTaskNotifications,
  requestSystemNotifyPermission,
  TASK_NOTIFY_PREF_KEY,
  TASK_NOTIFY_SYSTEM_PREF_KEY,
} from "@/agent/sockets/task-notification"

import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@blade-hq/ui/components/accordion"
import { settingsRegions, type SettingsEntry, type SettingsTab, type SettingsPanelTab } from "./settings-regions"
export type { SettingsTab } from "./settings-regions"

const ApiKeysPanel = lazy(() => import("./ApiKeysPanel").then((m) => ({ default: m.ApiKeysPanel })))
const EnvBucketsPanel = lazy(() => import("./EnvBucketsPanel").then((m) => ({ default: m.EnvBucketsPanel })))
const RuntimePanel = lazy(() => import("./RuntimePanel").then((m) => ({ default: m.RuntimePanel })))
const AdvancedPanel = lazy(() => import("./SettingsAboutPanel").then((m) => ({ default: m.AdvancedPanel })))
const ConnectionPanel = lazy(() => import("./SettingsComputerPanels").then((m) => ({ default: m.ConnectionPanel })))
const AdvancedPreferences = lazy(() => import("./SettingsGeneralPanel").then((m) => ({ default: m.AdvancedPreferences })))
const GeneralPanel = lazy(() => import("./SettingsGeneralPanel").then((m) => ({ default: m.GeneralPanel })))
const UserProfileSettingsPanel = lazy(() => import("./UserProfileSettingsPanel").then((m) => ({ default: m.UserProfileSettingsPanel })))
const PersonalModelsPanel = lazy(() => import("./PersonalModelsPanel").then((m) => ({ default: m.PersonalModelsPanel })))

const PackSettingsPanel = lazy(() => import("./PackSettingsPanel").then((m) => ({ default: m.PackSettingsPanel })))

type PreferenceField = "memory" | "hideTodo" | "taskNotify" | "systemNotify"

interface PreferenceFieldState {
  read: boolean
  touched: boolean
}

function freshPreferenceState(): Record<PreferenceField, PreferenceFieldState> {
  return {
    memory: { read: false, touched: false },
    hideTodo: { read: false, touched: false },
    taskNotify: { read: false, touched: false },
    systemNotify: { read: false, touched: false },
  }
}

const PANEL_ICONS: Record<SettingsTab, LucideIcon> = {
 packs: Settings, general: Settings, profile: UserRound, runtime: Monitor,
 "env-buckets": Variable, "api-keys": KeyRound, "personal-models": Settings, advanced: Wrench, more: Wrench,
}

const TAB_CONTENT_CLASS = "flex min-h-0 flex-1 flex-col overflow-hidden"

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

  const profile = usePackProfileStore((state) => state.profile)
  const regions = settingsRegions(profile)
  const [isOpening, startOpening] = useTransition()
  const [tab, setTab] = useState<SettingsTab>("general")
  const inAdvanced = regions.advanced.some((entry) => entry.value === tab)
  const activeTab: SettingsTab = inAdvanced || tab === "more" ? "more" : regions.tabs.some((entry) => entry.value === tab) ? tab : "packs"
  const navigation: (SettingsEntry | { value: "more"; label: string; icon?: undefined })[] = [...regions.tabs, { value: "more" as const, label: "高级" }]
  const [browserUrlDraft, setBrowserUrlDraft] = useState("")
  const [memoryDefaultEnabled, setMemoryDefaultEnabled] = useState(true)
  const [hideTodo, setHideTodo] = useState(false)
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
      ;(tabTriggerRefs.current[requestedTab] ?? tabTriggerRefs.current.more)?.focus({ preventScroll: true })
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

  const renderPreferences = (section: "notifications" | "preferences") => (<GeneralPanel section={section}
              browserUrlDraft={browserUrlDraft}
              setBrowserUrlDraft={setBrowserUrlDraft}
              memoryDefaultEnabled={memoryDefaultEnabled}
              setMemoryDefaultEnabled={(value) =>
                markPreferenceTouched("memory", value, setMemoryDefaultEnabled)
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
            />)

  const renderPanel = (value: SettingsPanelTab): ReactNode => {
    switch (value) {
      case "packs": return (<PackSettingsPanel />)
      case "profile": return (userId ? <UserProfileSettingsPanel key={userId} userId={userId} /> : null)
      case "personal-models": return (userId ? (
        <PersonalModelsPanel key={userId} userId={userId} onClose={() => onOpenChange(false)} />
      ) : null)
      case "api-keys": return (<ApiKeysPanel active />)
      case "env-buckets": return (<EnvBucketsPanel active />)
      case "runtime": return (<RuntimePanel>
              <div className="rounded-lg border border-border bg-card px-3 py-2 text-sm text-muted-foreground">
                云电脑重启、重置和升级请到 Blade OS 的沙盒管理操作。
              </div>
              <div className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2"><div><div className="text-sm">会话控制台</div><div className="mt-0.5 text-xs text-muted-foreground">查看当前账号的运行会话</div></div><Button type="button" onClick={() => { onOpenChange(false); navigate("/sessions") }} className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs"><ExternalLink size={13} />打开</Button></div>
              <ConnectionPanel />
            </RuntimePanel>)
      case "advanced": return (<div className="flex min-h-0 flex-1 flex-col overflow-auto">{renderPreferences("preferences")}<AdvancedPanel /></div>)
      case "general": return renderPreferences("notifications")
    }
  }

  useEffect(() => {
    if (!open || !inAdvanced) return
    const frame = requestAnimationFrame(() => tabTriggerRefs.current[tab]?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [open, inAdvanced, tab])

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
        <div data-slot="dialog-header" className="flex h-12 shrink-0 items-center justify-between border-b border-border px-4">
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
          value={activeTab}
          onValueChange={(value) => startOpening(() => setTab(value === "more" ? (regions.advanced[0]?.value ?? "more") : value as SettingsTab))}
          orientation="vertical"
          className="flex flex-1 flex-col overflow-hidden sm:flex-row"
        >
          <TabsList
            aria-label="设置分类"
            className="flex w-full shrink-0 gap-0.5 overflow-x-auto border-b border-border bg-card p-2 sm:w-44 sm:flex-col sm:overflow-x-visible sm:border-b-0 sm:border-r"
          >
            {navigation.map(({ value, label, icon }) => { const Icon = icon ?? PANEL_ICONS[value]; return (
              <TabsTrigger
                key={value}
                value={value}
                ref={(element) => {
                  tabTriggerRefs.current[value] = element
                }}
                className={`flex shrink-0 items-center gap-2 rounded-md px-3 py-2 text-xs font-medium transition-colors ${
                  activeTab === value
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon size={13} />
                {label}
              </TabsTrigger>
            )})}
          </TabsList>

          <TabsContent value={activeTab} className={TAB_CONTENT_CLASS} aria-busy={isOpening}>
            <Suspense fallback={<p className="p-5 text-sm text-muted-foreground">正在加载...</p>}>
              {activeTab === "more" ? (
                <Accordion type="single" collapsible value={tab === "more" ? "" : tab}
                  onValueChange={(value) => startOpening(() => setTab((value || "more") as SettingsTab))}
                  className="overflow-auto px-5 py-3">
                  <AdvancedPreferences hideTodo={hideTodo} setHideTodo={(value) => markPreferenceTouched("hideTodo",value,setHideTodo)} onSave={() => void handleSavePreferences()} onCancel={() => onOpenChange(false)} />
                  {regions.advanced.map((entry) => <AccordionItem key={entry.value} value={entry.value}>
                    <AccordionTrigger ref={(element) => { tabTriggerRefs.current[entry.value] = element }}>{entry.icon ? <entry.icon size={13} aria-hidden="true" /> : null}{entry.label}</AccordionTrigger>
                    <AccordionContent>{tab === entry.value ? renderPanel(entry.value) : null}</AccordionContent>
                  </AccordionItem>)}
                </Accordion>
              ) : renderPanel(activeTab)}
            </Suspense>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
    </>
  )
}
