import { useConfigStore } from "@/stores/config-store"
import {
  sessionsApi,
  userPreferencesApi,
  useSessionStore,
} from "@blade-hq/agent-kit/react"
import { KeyRound, Settings, Variable, X } from "lucide-react"
import { useEffect, useState } from "react"

import { ApiKeysPanel } from "./ApiKeysPanel"
import { EnvBucketsPanel } from "./EnvBucketsPanel"

export type SettingsTab = "general" | "api-keys" | "env-buckets"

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
                onSave={() => void handleSaveConfig()}
                onCancel={() => onOpenChange(false)}
                onEnterPressed={() => void handleSaveConfig()}
                onEscPressed={() => {
                  if (!isSavingConfig) onOpenChange(false)
                }}
              />
            )}
            {tab === "api-keys" && <ApiKeysPanel active={tab === "api-keys"} />}
            {tab === "env-buckets" && <EnvBucketsPanel active={tab === "env-buckets"} />}
          </div>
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
  onSave: () => void
  onCancel: () => void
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
