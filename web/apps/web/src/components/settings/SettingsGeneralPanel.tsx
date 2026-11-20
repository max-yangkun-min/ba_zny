import { Button } from "@blade-hq/ui/composites/button"
import { Loader2 } from "lucide-react"
import type { KeyboardEvent } from "react"

import { isSystemNotifySupported } from "@/agent/sockets/task-notification"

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
  showComposerStatsDraft: boolean
  setShowComposerStatsDraft: (value: boolean) => void
  showBuiltinSkillsDraft: boolean
  setShowBuiltinSkillsDraft: (value: boolean) => void
  isSavingConfig: boolean
  configLoading: boolean
  onSave: () => void
  onCancel: () => void
  onEnterPressed: () => void
}

export function GeneralPanel(props: GeneralPanelProps) {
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
    showComposerStatsDraft,
    setShowComposerStatsDraft,
    showBuiltinSkillsDraft,
    setShowBuiltinSkillsDraft,
    isSavingConfig,
    configLoading,
    onSave,
    onCancel,
    onEnterPressed,
  } = props
  const handleKey = (event: KeyboardEvent) => {
    if (event.key === "Enter") {
      event.preventDefault()
      onEnterPressed()
    }
  }

  return (
    <>
      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        <div className="space-y-2">
          <label
            htmlFor="browser-url-input"
            className="block text-[11px] font-medium tracking-wide text-muted-foreground"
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
            className="w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground outline-none transition-colors focus:border-ring"
          />
          <div className="text-xs text-muted-foreground">
            开始聊天后，右侧预览区会自动出现这个网页标签
          </div>
        </div>

        <label className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2">
          <span className="text-sm text-foreground">新会话默认使用记忆</span>
          <input
            type="checkbox"
            checked={memoryDefaultEnabled}
            onChange={(event) => setMemoryDefaultEnabled(event.target.checked)}
            disabled={configLoading || isSavingConfig}
            className="h-4 w-4 rounded border-border"
          />
        </label>

        <label className="flex items-start justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2">
          <span>
            <span className="block text-sm text-foreground">关闭 todo 功能</span>
            <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
              关闭后将同时隐藏任务进度，并让智能体不再使用待办工具。
            </span>
          </span>
          <input
            type="checkbox"
            checked={hideTodo}
            onChange={(event) => setHideTodo(event.target.checked)}
            disabled={configLoading || isSavingConfig}
            className="mt-0.5 h-4 w-4 shrink-0 rounded border-border"
          />
        </label>
        <label className="flex items-start justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2">
          <span>
            <span className="block text-sm text-foreground">
              用「商店」收纳技能、知识库和应用市场
            </span>
            <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
              开启后，左侧导航里这三项会合成一个「商店」，鼠标移上去展开选择。
            </span>
          </span>
          <input
            type="checkbox"
            checked={groupNavIntoStore}
            onChange={(event) => setGroupNavIntoStore(event.target.checked)}
            disabled={configLoading || isSavingConfig}
            className="mt-0.5 h-4 w-4 shrink-0 rounded border-border"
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
        <AdvancedDisplaySettings
          showComposerStats={showComposerStatsDraft}
          setShowComposerStats={setShowComposerStatsDraft}
          showBuiltinSkills={showBuiltinSkillsDraft}
          setShowBuiltinSkills={setShowBuiltinSkillsDraft}
          disabled={configLoading || isSavingConfig}
        />
      </div>

      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
        <Button
          type="button"
          onClick={onCancel}
          disabled={isSavingConfig}
          className="rounded-md px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
        >
          取消
        </Button>
        <Button
          type="button"
          onClick={onSave}
          disabled={configLoading || isSavingConfig || requestingSystemNotify}
          className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          保存
        </Button>
      </div>
    </>
  )
}

function AdvancedDisplaySettings({
  showComposerStats,
  setShowComposerStats,
  showBuiltinSkills,
  setShowBuiltinSkills,
  disabled,
}: {
  showComposerStats: boolean
  setShowComposerStats: (value: boolean) => void
  showBuiltinSkills: boolean
  setShowBuiltinSkills: (value: boolean) => void
  disabled: boolean
}) {
  return (
    <details className="space-y-2">
      <summary className="cursor-pointer text-sm font-medium text-muted-foreground">
        开发者显示设置
      </summary>
      <label className="flex items-start justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2">
        <span>
          <span className="block text-sm text-foreground">在输入框下方显示用量统计</span>
          <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
            开启后，日常对话视图也会展示当前会话的上下文占用与耗时信息。
          </span>
        </span>
        <input
          type="checkbox"
          checked={showComposerStats}
          onChange={(event) => setShowComposerStats(event.target.checked)}
          disabled={disabled}
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-border"
        />
      </label>
      <label className="flex items-start justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2">
        <span>
          <span className="block text-sm text-foreground">显示系统内置技能</span>
          <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
            开启后，技能列表与输入框「/」候选会一并列出平台内置技能。
          </span>
        </span>
        <input
          type="checkbox"
          checked={showBuiltinSkills}
          onChange={(event) => setShowBuiltinSkills(event.target.checked)}
          disabled={disabled}
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-border"
        />
      </label>
    </details>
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
      <div className="text-[11px] font-medium tracking-wide text-muted-foreground">
        任务提醒
      </div>
      <label className="flex items-start justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2">
        <span>
          <span className="block text-sm text-foreground">任务完成时提醒我</span>
          <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
            仅在任务完成或等待你回复时提醒；后台任务的进度和完成状态不提醒。
          </span>
        </span>
        <input
          type="checkbox"
          checked={taskNotifyEnabled}
          onChange={(event) => setTaskNotifyEnabled(event.target.checked)}
          disabled={disabled}
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-border"
        />
      </label>
      <label className="flex items-start justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2">
        <span>
          <span className="block text-sm text-foreground">使用系统级通知</span>
          <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
            {systemHint}
          </span>
          <span aria-live="polite" className="mt-1 block text-xs leading-5 text-primary">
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
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-border"
        />
      </label>
    </div>
  )
}
