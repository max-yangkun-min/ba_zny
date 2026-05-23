import { useConfigStore } from "@/stores/config-store"
import {
  type PreviewTarget,
  useChatStore,
  useSessionStore,
  useUiStore,
} from "@blade-hq/agent-kit/react"
import { useEffect, useMemo, useRef } from "react"
import {
  type ImperativePanelHandle,
  Panel,
  PanelGroup,
  PanelResizeHandle,
} from "react-resizable-panels"
import { CenterPanel } from "./CenterPanel"
import { GlobalHeader } from "./GlobalHeader"
import { LeftPanel } from "./LeftPanel"
import { RightPanel } from "./RightPanel"

const FIXED_BROWSER_PREVIEW_KEY = "__fixed_browser_preview__"
const EMPTY_MESSAGES: never[] = []

function buildFixedBrowserPreviewTarget(browserUrl: string): PreviewTarget | null {
  const trimmed = browserUrl.trim()
  if (!trimmed) return null

  try {
    const parsed = new URL(trimmed)
    const host = parsed.host || parsed.hostname || "网页"
    return {
      type: "url",
      content: parsed.toString(),
      title: `网页 · ${host}`,
      key: FIXED_BROWSER_PREVIEW_KEY,
    }
  } catch {
    return null
  }
}

function FixedBrowserPreviewSync() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const messages = useChatStore(
    (state) => (activeSessionId ? state.messages[activeSessionId] : null) ?? EMPTY_MESSAGES,
  )
  const browserUrl = useConfigStore((state) => state.browserUrl)
  const artifacts = useUiStore((state) => state.artifacts)
  const upsertArtifact = useUiStore((state) => state.upsertArtifact)
  const removeArtifactByKey = useUiStore((state) => state.removeArtifactByKey)
  const fixedBrowserPreview = useMemo(
    () => buildFixedBrowserPreviewTarget(browserUrl),
    [browserUrl],
  )
  const currentFixedBrowserArtifact = useMemo(
    () => artifacts.find((artifact) => artifact.key === FIXED_BROWSER_PREVIEW_KEY) ?? null,
    [artifacts],
  )

  useEffect(() => {
    if (!activeSessionId || messages.length === 0 || fixedBrowserPreview == null) {
      removeArtifactByKey(FIXED_BROWSER_PREVIEW_KEY)
      return
    }

    if (
      currentFixedBrowserArtifact?.content === fixedBrowserPreview.content &&
      currentFixedBrowserArtifact?.title === fixedBrowserPreview.title
    ) {
      return
    }

    upsertArtifact(fixedBrowserPreview, { reveal: true, activate: false })
  }, [
    activeSessionId,
    currentFixedBrowserArtifact,
    fixedBrowserPreview,
    messages.length,
    removeArtifactByKey,
    upsertArtifact,
  ])

  return null
}

export function AppShell() {
  const leftCollapsed = useUiStore((s) => s.leftPanelCollapsed)
  const leftPanelSize = useUiStore((s) => s.leftPanelSize)
  const rightCollapsed = useUiStore((s) => s.rightPanelCollapsed)
  const setLeftPanelCollapsed = useUiStore((s) => s.setLeftPanelCollapsed)
  const setLeftPanelSize = useUiStore((s) => s.setLeftPanelSize)
  const leftPanelRef = useRef<ImperativePanelHandle>(null)

  useEffect(() => {
    const panel = leftPanelRef.current
    if (!panel) return

    if (leftCollapsed) {
      if (!panel.isCollapsed()) {
        panel.collapse()
      }
      return
    }

    if (panel.isCollapsed()) {
      panel.expand(leftPanelSize)
    }
  }, [leftCollapsed, leftPanelSize])

  return (
    <div className="flex h-screen flex-col bg-[hsl(var(--background))]">
      <FixedBrowserPreviewSync />
      <GlobalHeader />
      <div className="min-h-0 flex-1">
        <PanelGroup direction="horizontal" className="h-full">
          <Panel
            ref={leftPanelRef}
            defaultSize={leftPanelSize}
            minSize={12}
            collapsedSize={0}
            collapsible
            onCollapse={() => setLeftPanelCollapsed(true)}
            onExpand={() => setLeftPanelCollapsed(false)}
            onResize={(size) => {
              if (size > 0) {
                setLeftPanelSize(size)
              }
            }}
          >
            <LeftPanel />
          </Panel>
          <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)]" />
          <Panel defaultSize={55} minSize={28}>
            <CenterPanel />
          </Panel>
          {!rightCollapsed && (
            <>
              <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)]" />
              <Panel defaultSize={25} minSize={24} collapsible>
                <RightPanel />
              </Panel>
            </>
          )}
        </PanelGroup>
      </div>
    </div>
  )
}
