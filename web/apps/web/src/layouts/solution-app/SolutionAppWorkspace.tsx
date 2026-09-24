import type { SessionInfo, Solution, SolutionAppUiConfig, MessageContent, MessageContentPart } from "@/agent"
import {
  sendSessionMessage,
  sessionRegistry,
  upsertKnownSession,
  useSessionStore,
  useUiStore,
} from "@/agent"
import { useEffect, useMemo, useRef } from "react"
import { ResizablePanel, ResizablePanelGroup } from "@blade-hq/ui/composites/resizable"
import { PanelSeparator } from "@/components/layout/ResizeHandle"
import { FileTree } from "../../components/workspace/FileTree"
import { CenterPanel } from "../../components/layout/CenterPanel"
import { PreviewPanel } from "../../components/preview/PreviewPanel"
import { openFileInPreview } from "../../components/preview/open-file"
import { SolutionAppHeader } from "./SolutionAppHeader"
import { PipelineBar } from "./PipelineBar"
import { MetaPanel } from "./MetaPanel"
import { useSolutionAppState } from "./hooks"
import { solutionRouteSegment } from "@/lib/solution-route"

type Props = {
  sessionId: string
  session: SessionInfo
  solution: Solution
}

const INITIAL_MESSAGE_SENT_KEY_PREFIX = "solution_initial_message_sent:"

export function SolutionAppWorkspace({ sessionId, session, solution }: Props) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const setActiveSession = useSessionStore((state) => state.setActiveSession)
  const pushArtifact = useUiStore((s) => s.pushArtifact)
  const artifacts = useUiStore((s) => s.artifacts)
  const activeArtifactIndex = useUiStore((s) => s.activeArtifactIndex)

  const appState = useSolutionAppState(sessionId)

  const uiConfig = useMemo<SolutionAppUiConfig>(() => {
    const raw = solution.ui_config
    if (raw?.branding) return raw as SolutionAppUiConfig
    return {
      branding: { name: solution.name || "Solution App", icon_text: (solution.name || "S")[0] },
      list: { title: "项目列表", create_button: "新建项目" },
      create: { title: "创建项目", submit_button: "创建", sections: [] },
    }
  }, [solution.ui_config, solution.name])

  const shouldAutoSendRef = useRef<boolean | null>(null)
  if (shouldAutoSendRef.current === null) {
    const initialMessageSentKey = `${INITIAL_MESSAGE_SENT_KEY_PREFIX}${sessionId}`
    const initialMessageSent = sessionStorage.getItem(initialMessageSentKey) === "true"
    sessionStorage.removeItem(initialMessageSentKey)
    shouldAutoSendRef.current =
      sessionRegistry.hasAutoStart(sessionId) && !initialMessageSent
  }

  useEffect(() => {
    upsertKnownSession(session)
    if (activeSessionId !== sessionId) {
      setActiveSession(sessionId)
    }
  }, [activeSessionId, session, sessionId, setActiveSession])

  const autoSentRef = useRef(false)
  useEffect(() => {
    if (autoSentRef.current || activeSessionId !== sessionId) return
    if (!shouldAutoSendRef.current) return
    autoSentRef.current = true

    const parts: string[] = []
    if (session.intent) parts.push(session.intent)
    if (solution.initial_message && solution.initial_message !== session.intent) {
      parts.push(solution.initial_message)
    }
    const initialMessage = parts.join("\n\n") || null
    // 真正发送时才领取资格（每个新建会话一次），离开再回来不会重复发。
    if (!initialMessage || !sessionRegistry.consumeAutoStart(sessionId)) return

    useSessionStore.getState().setMode(sessionId, "executing")

    const storageKey = `pending_files:${sessionId}`
    const raw = sessionStorage.getItem(storageKey)
    sessionStorage.removeItem(storageKey)

    let message: MessageContent = initialMessage
    if (raw) {
      try {
        const fileNames = JSON.parse(raw) as string[]
        if (fileNames.length > 0) {
          const parts: MessageContentPart[] = [
            { type: "text" as const, text: initialMessage },
            ...fileNames.map((name) => ({
              type: "text" as const,
              text: `[附件: ${name}] 已上传到工作区路径: ./${name}`,
            })),
          ]
          message = parts
        }
      } catch {
        // ignore
      }
    }

    void sendSessionMessage(sessionId, message, "executing")
  }, [activeSessionId, sessionId, session.intent, solution.initial_message])

  if (activeSessionId !== sessionId) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">
        <p>加载工作环境中...</p>
      </div>
    )
  }

  const solutionId = session.solution_id || solution.id
  const backParams = new URLSearchParams({ source_session_id: sessionId })
  const status = session.status === "running" ? "running" : "idle"
  const hasPipelineOrMeta = (appState?.pipeline?.length ?? 0) > 0 || Object.keys(appState?.meta ?? {}).length > 0

  return (
    <div className="flex h-screen flex-col bg-background">
      <SolutionAppHeader
        uiConfig={uiConfig}
        title={session.intent || uiConfig.branding.name}
        backTo={`/sol/${solutionRouteSegment(solutionId)}?${backParams.toString()}`}
        status={status as "running" | "idle"}
      />
      <ResizablePanelGroup orientation="horizontal" className="min-h-0 flex-1">
        {/* Left: File Tree */}
        <ResizablePanel style={{ overflow: "hidden" }} defaultSize="15%" minSize="10%" maxSize="30%">
          <div className="flex h-full flex-col overflow-y-auto bg-background">
            <div className="border-b border-border/50 p-3">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
                <svg aria-hidden="true" className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"
                  />
                </svg>
                项目文件
              </h3>
            </div>
            <FileTree
              sessionId={sessionId}
              onOpenFile={async (path, name) => {
                await openFileInPreview(sessionId, path, name, pushArtifact)
              }}
            />
          </div>
        </ResizablePanel>
        <PanelSeparator disableDoubleClick />

        {/* Center: Pipeline + Meta + Preview */}
        <ResizablePanel style={{ overflow: "hidden" }} defaultSize="55%" minSize="30%">
          <div className="flex h-full flex-col overflow-hidden">
            {hasPipelineOrMeta && (
              <div className="flex shrink-0 items-center border-b border-border bg-background px-6 py-3">
                <PipelineBar steps={appState?.pipeline} className="w-1/2 pr-6" />
                <MetaPanel entries={appState?.meta} className="w-1/2 border-l border-border pl-6" />
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto">
              <PreviewPanel artifacts={artifacts} activeIndex={activeArtifactIndex} />
            </div>
          </div>
        </ResizablePanel>
        <PanelSeparator disableDoubleClick />

        {/* Right: Chat */}
        <ResizablePanel style={{ overflow: "hidden" }} defaultSize="30%" minSize="20%" maxSize="50%">
          <CenterPanel />
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  )
}
