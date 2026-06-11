import {
  type ActiveRightTab,
  buildMessageContent,
  getSocket,
  publishedAppsApi,
  useChatStore,
  useCheckSkillFile,
  useSessionStore,
  useSkills,
  useUiStore,
} from "@blade-hq/agent-kit/react"
import { extractLatestPlanMessages } from "@blade-hq/agent-kit/plan"
import {
  FileText,
  PanelRightOpen,
  Upload,
  Loader2,
  Trash2,
} from "lucide-react"
import type { ComponentType, ReactNode, FormEvent } from "react"
import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  type DeployBumpMode,
  deployVibeCodingSession,
  getVibeCodingSessionStatus,
  listVibeCodingDeployVersions,
} from "@blade-hq/agent-kit/api/vibe-coding"

const EMPTY_MESSAGES: never[] = []

function lazyNamed<TName extends string>(
  // biome-ignore lint/suspicious/noExplicitAny: ComponentType generic requires any for dynamic module loading
  loader: () => Promise<Record<TName, ComponentType<any>>>,
  name: TName,
) {
  return lazy(async () => ({ default: (await loader())[name] }))
}

const PlanVisualization = lazyNamed(() => import("@blade-hq/agent-kit/plan"), "PlanVisualization")
const PreviewPanel = lazyNamed(() => import("../preview/PreviewPanel"), "PreviewPanel")
const SkillTestPanel = lazyNamed(() => import("./SkillTestPanel"), "SkillTestPanel")
const VibeCodingServicePanel = lazyNamed(
  () => import("./VibeCodingServicePanel"),
  "VibeCodingServicePanel",
)
const VibeCodingPreviewPanel = lazyNamed(
  () => import("./VibeCodingPreviewPanel"),
  "VibeCodingPreviewPanel",
)
const AccessUrlPanel = lazyNamed(
  () => import("../studio/vibe-coding-v2/AccessUrlPanel"),
  "AccessUrlPanel",
)

function TabBar({
  tabs,
  tab,
  setTab,
  actions,
}: {
  tabs: [ActiveRightTab, string][]
  tab: ActiveRightTab
  setTab: (tab: ActiveRightTab) => void
  actions?: ReactNode
}) {
  return (
    <div className="flex items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3">
      <div className="flex">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`relative px-3 py-2.5 text-xs font-medium transition-colors ${
              tab === id
                ? "text-[hsl(var(--foreground))]"
                : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
            }`}
          >
            {label}
            {tab === id && (
              <span className="absolute inset-x-2 bottom-0 h-px bg-[hsl(var(--primary))]" />
            )}
          </button>
        ))}
      </div>
      {actions && <div className="flex items-center">{actions}</div>}
    </div>
  )
}

type DeployVersion = [number, number, number]

function parseDeployVersion(version: string | null | undefined): DeployVersion | null {
  const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(version || "")
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function suggestNextDeployVersion(
  version: string | null | undefined,
  bump: DeployBumpMode,
): string {
  const parsed = parseDeployVersion(version)
  const [major, minor, patch] = parsed ?? [0, 0, 0]
  if (bump === "major") return `v${major + 1}.0.0`
  if (bump === "minor") return `v${major}.${minor + 1}.0`
  return `v${major}.${minor}.${patch + 1}`
}

function buildDeployVersionOptions(latestVersion: string | null | undefined): {
  major: string
  minor: string
  patch: string
} {
  return {
    major: suggestNextDeployVersion(latestVersion, "major"),
    minor: suggestNextDeployVersion(latestVersion, "minor"),
    patch: suggestNextDeployVersion(latestVersion, "patch"),
  }
}

interface DeployModalProps {
  versionOptions: {
    major: string
    minor: string
    patch: string
  }
  bumpMode: DeployBumpMode
  onBumpModeChange: (value: DeployBumpMode) => void
  latestVersion: string
  onClose: () => void
  onSubmit: (note: string, bumpMode: DeployBumpMode) => Promise<void>
  submitting: boolean
}

function DeployModal({
  versionOptions,
  bumpMode,
  onBumpModeChange,
  latestVersion,
  onClose,
  onSubmit,
  submitting,
}: DeployModalProps) {
  const [note, setNote] = useState("")
  const bumpOptions = useMemo(
    () => [
      { mode: "major" as const, label: "大版本", version: versionOptions.major },
      { mode: "minor" as const, label: "小版本", version: versionOptions.minor },
      { mode: "patch" as const, label: "补丁", version: versionOptions.patch },
    ],
    [versionOptions],
  )

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    try {
      await onSubmit(note.trim(), bumpMode)
      onClose()
    } catch {
      // 由调用方统一报错提示
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-md rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-6 shadow-xl">
        <h2 className="mb-4 text-base font-semibold text-[hsl(var(--foreground))]">发布 Vibe Coding 项目</h2>
        <div className="mb-4 flex flex-col gap-2 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
          <p>
            最新版本：
            <span className="ml-1 font-mono text-[hsl(var(--foreground))]">{latestVersion}</span>
          </p>
          <p className="mt-1.5 text-[hsl(var(--foreground))]">发布形式:</p>
          <div className="mt-1 flex overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/30 text-[11px]">
            {bumpOptions.map((item, index) => (
              <button
                type="button"
                key={item.mode}
                onClick={() => onBumpModeChange(item.mode)}
                className={`flex min-w-0 flex-1 flex-col items-start gap-1 px-2 py-2 transition-colors ${
                  bumpMode === item.mode
                    ? "bg-[hsl(var(--background))] text-[hsl(var(--foreground))]"
                    : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--background))]/50"
                } ${
                  index === bumpOptions.length - 1
                    ? ""
                    : "border-r border-[hsl(var(--border))]"
                }`}
              >
                <span className="font-medium text-[hsl(var(--foreground))]">{item.label}</span><span className="font-mono text-[hsl(var(--muted-foreground))]">
                  {item.version}
                </span>
              </button>
            ))}
          </div>
          <p className="mt-2">
            <span>发布版本：</span>
            <span className="ml-1 font-mono text-[hsl(var(--foreground))]">
              {versionOptions[bumpMode]}
            </span>
          </p>
        </div>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="deploy-note" className="text-sm text-[hsl(var(--muted-foreground))]">
              发布描述
            </label>
            <textarea
              id="deploy-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="min-h-24 resize-y rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
              placeholder="本次发布说明"
            />
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg px-4 py-2 text-sm text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="flex items-center gap-1.5 rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:opacity-60"
            >
              {submitting && <Loader2 size={14} className="animate-spin" />}
              提交发布
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

export function RightPanel() {
  const queryClient = useQueryClient()
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const templateId = useSessionStore(
    (state) => state.sessions.find((s) => s.id === activeSessionId)?.template_id,
  )
  const solutionId = useSessionStore(
    (state) => state.sessions.find((s) => s.id === activeSessionId)?.solution_id,
  )
  const isVibeCoding = templateId === "vibe_coding"
  const isVibeCodingV2 = solutionId === "vibe-coding-v2"
  const [showDeployModal, setShowDeployModal] = useState(false)
  const [deploying, setDeploying] = useState(false)
  const [deployBumpMode, setDeployBumpMode] = useState<DeployBumpMode>("patch")

  const tab = useUiStore((state) => state.activeRightTab)
  const setTab = useUiStore((state) => state.setActiveRightTab)
  const artifacts = useUiStore((state) => state.artifacts)
  const activeIndex = useUiStore((state) => state.activeArtifactIndex)
  const setRightPanelCollapsed = useUiStore((state) => state.setRightPanelCollapsed)
  const { exists: hasSkillTest, refetch: refetchSkillFile } = useCheckSkillFile(activeSessionId)
  const isStreaming = useChatStore(
    (state) => (activeSessionId ? state.isStreaming[activeSessionId] : false) ?? false,
  )
  const { data: activeSessionStatus, refetch: refetchActiveSessionStatus } = useQuery({
    queryKey: ["vibe-coding-session-status", activeSessionId],
    queryFn: () => getVibeCodingSessionStatus(activeSessionId as string),
    enabled: Boolean(isVibeCoding && activeSessionId),
    refetchInterval: isVibeCoding ? 8_000 : false,
  })
  const {
    data: deployVersions,
    refetch: refetchDeployVersions,
  } = useQuery({
    queryKey: ["vibe-coding-deploy-versions", activeSessionId],
    queryFn: () => listVibeCodingDeployVersions(activeSessionId as string),
    enabled: Boolean(isVibeCoding && activeSessionId),
    staleTime: 0,
  })
  const { data: publishedApps } = useQuery({
    queryKey: ["published-apps"],
    queryFn: () => publishedAppsApi.listPublishedApps(),
    enabled: Boolean(isVibeCodingV2 && activeSessionId),
    refetchInterval: isVibeCodingV2 ? 8_000 : false,
  })
  const isVibeCodingV2Published = useMemo(
    () => Boolean(publishedApps?.some((app) => app.session_id === activeSessionId)),
    [activeSessionId, publishedApps],
  )

  const latestDeployVersion = useMemo(
    () =>
      deployVersions?.length ? deployVersions[0]!.version : activeSessionStatus?.max_version || activeSessionStatus?.deploy_version,
    [deployVersions, activeSessionStatus?.max_version, activeSessionStatus?.deploy_version],
  )
  const versionOptions = useMemo(
    () => buildDeployVersionOptions(latestDeployVersion),
    [latestDeployVersion],
  )

  async function handleDeploy(note: string, bump: DeployBumpMode) {
    if (!activeSessionId) return
    setDeploying(true)
    try {
      const result = await deployVibeCodingSession(activeSessionId, note, bump)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["vibe-coding-sessions"] }),
        queryClient.invalidateQueries({
          queryKey: ["vibe-coding-deploy-versions", activeSessionId],
        }),
        refetchActiveSessionStatus(),
      ])
      toast.success(`发布成功：${result.version}`)
      setShowDeployModal(false)
    } catch (err) {
      toast.error((err as Error).message || "发布失败")
      throw err
    } finally {
      setDeploying(false)
    }
  }

  // Check if there are planning messages to decide whether to show the "规划" tab
  const messages = useChatStore(
    (state) => (activeSessionId ? state.messages[activeSessionId] : null) ?? EMPTY_MESSAGES,
  )
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const hasPlan = planMessages.length > 0
  const shouldHideEmptyPreview =
    !hasPlan &&
    !hasSkillTest &&
    !isVibeCoding &&
    !isVibeCodingV2 &&
    artifacts.length === 0
  // Refetch skill file status when streaming completes
  useEffect(() => {
    if (!isStreaming) {
      void refetchSkillFile()
    }
  }, [isStreaming, refetchSkillFile])

  useEffect(() => {
    if (shouldHideEmptyPreview) {
      setRightPanelCollapsed(true)
    }
  }, [setRightPanelCollapsed, shouldHideEmptyPreview])

  const tabs = useMemo<[ActiveRightTab, string][]>(() => {
    const result: [ActiveRightTab, string][] = []
    if (hasPlan) result.push(["situation", "规划"])
    result.push(["preview", "预览"])
    if (hasSkillTest) result.push(["skill-test", "测试 SKILL"])
    if (isVibeCoding) {
      result.push(["vibe-service", "服务管理"])
      result.push(["vibe-preview", "测试预览"])
    }
    if (isVibeCodingV2) {
      result.push(["vibe-access", "访问地址"])
    }
    return result
  }, [hasPlan, hasSkillTest, isVibeCoding, isVibeCodingV2])

  // Fall back to "preview" if current tab is no longer valid
  const effectiveTab = useMemo(() => {
    const validTabs = tabs.map(([id]) => id)
    if (validTabs.includes(tab)) return tab
    return "preview" as ActiveRightTab
  }, [tab, tabs])

  const deployAction = isVibeCoding ? (
    <button
      type="button"
      disabled={!activeSessionStatus}
      onClick={async () => {
        await refetchDeployVersions()
        setDeployBumpMode("patch")
        setShowDeployModal(true)
      }}
      className="my-1.5 flex items-center gap-1 rounded-lg bg-[hsl(var(--primary))]/10 px-3 py-1 text-xs text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/20 disabled:cursor-not-allowed disabled:opacity-50"
    >
      <Upload size={13} />
      发布
    </button>
  ) : isVibeCodingV2 && activeSessionId ? (
    <button
      type="button"
      disabled={isStreaming}
      onClick={() => {
        const text = isVibeCodingV2Published ? "下线此应用" : "发布此应用"
        if (isVibeCodingV2Published && !window.confirm("确认下线此应用？")) {
          return
        }
        getSocket().send(activeSessionId, buildMessageContent(text, []), "executing")
      }}
      className={`my-1.5 flex items-center gap-1 rounded-lg px-3 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50 ${
        isVibeCodingV2Published
          ? "bg-[hsl(var(--destructive))]/10 text-[hsl(var(--destructive))] hover:bg-[hsl(var(--destructive))]/15"
          : "bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/20"
      }`}
    >
      {isVibeCodingV2Published ? <Trash2 size={13} /> : <Upload size={13} />}
      {isVibeCodingV2Published ? "下线" : "发布"}
    </button>
  ) : null

  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      <TabBar tabs={tabs} tab={effectiveTab} setTab={setTab} actions={deployAction} />
      <div className="min-h-0 flex-1">
        {effectiveTab === "preview" ? (
          <Suspense fallback={<PanelLoading label="加载预览面板中..." />}>
            {isVibeCodingV2 && activeSessionId ? (
              <VibeCodingPreviewPanel sessionId={activeSessionId} variant="v2" />
            ) : (
              <PreviewPanel artifacts={artifacts} activeIndex={activeIndex} />
            )}
          </Suspense>
        ) : effectiveTab === "skill-test" ? (
          <Suspense fallback={<PanelLoading label="加载测试面板中..." />}>
            <SkillTestPanel />
          </Suspense>
        ) : effectiveTab === "vibe-service" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载服务管理中..." />}>
            <VibeCodingServicePanel sessionId={activeSessionId} />
          </Suspense>
        ) : effectiveTab === "vibe-preview" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载测试预览中..." />}>
            <VibeCodingPreviewPanel
              sessionId={activeSessionId}
              variant={isVibeCodingV2 ? "v2" : "legacy"}
            />
          </Suspense>
        ) : effectiveTab === "vibe-access" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载访问地址中..." />}>
            <AccessUrlPanel sessionId={activeSessionId} />
          </Suspense>
        ) : activeSessionId ? (
          <PlanPanel sessionId={activeSessionId} />
        ) : (
          <EmptyState
            icon={PanelRightOpen}
            title="选择一个会话"
            description="右侧会显示规划进度和文件预览。"
          />
        )}
      </div>
      {showDeployModal && activeSessionStatus && (
        <DeployModal
          versionOptions={versionOptions}
          bumpMode={deployBumpMode}
          onBumpModeChange={setDeployBumpMode}
          latestVersion={
            latestDeployVersion || activeSessionStatus.deploy_version || "暂无版本"
          }
          onClose={() => setShowDeployModal(false)}
          onSubmit={handleDeploy}
          submitting={deploying}
        />
      )}
    </div>
  )
}

function PlanPanel({ sessionId }: { sessionId: string }) {
  const messages = useChatStore((state) => state.messages[sessionId] ?? EMPTY_MESSAGES)
  const sessionStatus = useSessionStore(
    (state) => state.sessions.find((session) => session.id === sessionId)?.status,
  )
  const mode = useSessionStore((state) => state.modes[sessionId] ?? "planning")
  const isStreaming = useChatStore((state) => state.isStreaming[sessionId] ?? false)
  const { data: allSkills } = useSkills()

  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const allSkillNames = useMemo(
    () => allSkills.map((skill) => ({ skillId: skill.skill_id, displayName: skill.display_name })),
    [allSkills],
  )
  const onAnswer = useCallback(
    (message: string, toolCallId: string, answerData: Record<string, unknown>) => {
      getSocket().send(sessionId, message, mode, { tool_call_id: toolCallId, ...answerData })
    },
    [mode, sessionId],
  )

  if (planMessages.length === 0) {
    return (
      <EmptyState
        icon={FileText}
        title="暂无规划内容"
        description="进入规划模式后，这里会显示技能探索和计划结构。"
      />
    )
  }

  return (
    <div className="h-full min-h-0 overflow-y-auto p-3">
      <div className="mb-2 flex items-center justify-between px-1">
        <div className="text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
          {mode === "planning" ? "技能探索" : "执行计划"}
        </div>
        <div className="text-[10px] text-[hsl(var(--muted-foreground))]">
          {mode === "planning" ? "嵌入式规划视图" : "最新计划"}
        </div>
      </div>
      <Suspense fallback={<PanelLoading label="加载规划视图中..." />}>
        <PlanVisualization
          messages={planMessages}
          allSkillNames={allSkillNames}
          onAnswer={onAnswer}
          sessionStatus={sessionStatus}
          isStreaming={isStreaming}
        />
      </Suspense>
    </div>
  )
}

function PanelLoading({ label }: { label: string }) {
  return (
    <div className="flex h-full items-center justify-center px-6 text-sm text-[hsl(var(--muted-foreground))]">
      <p>{label}</p>
    </div>
  )
}

function EmptyState({
  icon: Icon,
  title,
  description,
}: {
  icon: typeof PanelRightOpen
  title: string
  description: string
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))]">
        <Icon size={18} />
      </div>
      <div>
        <p className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</p>
        <p className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">{description}</p>
      </div>
    </div>
  )
}
