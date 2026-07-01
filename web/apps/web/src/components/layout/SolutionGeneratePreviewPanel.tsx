import {
  apiFetch,
  getSocket,
  sessionsApi,
  type SessionInfo,
  useChatStore,
  useSessionStore,
} from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { useEffect, useRef, useState } from "react"
import { useSolutionGenerateStore } from "../../stores/solution-generate-store"

const PREVIEW_CANVAS_WIDTH = 1920
const PREVIEW_CANVAS_HEIGHT = 1080

type SolutionInfo = {
  solution_test_session_id?: string | null
}

export function SolutionGeneratePreviewPanel({ editorSessionId }: { editorSessionId: string }) {
  const frameRef = useRef<HTMLDivElement | null>(null)
  const [scale, setScale] = useState(1)
  const storedTestSessionId = useSolutionGenerateStore((state) => state.solutionTestSessionId)
  const setSolutionTestSessionId = useSolutionGenerateStore((state) => state.setSolutionTestSessionId)
  const testSessionResetVersion = useSolutionGenerateStore((state) => state.testSessionResetVersion)

  const solutionInfoQuery = useQuery({
    queryKey: ["sessions", editorSessionId, "solution-info"],
    queryFn: async () =>
      (await apiFetch(
        `/api/sessions/${encodeURIComponent(editorSessionId)}/solution-info`,
      )) as SolutionInfo,
    enabled: Boolean(editorSessionId),
  })

  const previewSessionId =
    storedTestSessionId || solutionInfoQuery.data?.solution_test_session_id || null

  useEffect(() => {
    const backendTestSessionId = solutionInfoQuery.data?.solution_test_session_id
    if (backendTestSessionId && backendTestSessionId !== storedTestSessionId) {
      setSolutionTestSessionId(backendTestSessionId)
    }
  }, [solutionInfoQuery.data?.solution_test_session_id, setSolutionTestSessionId, storedTestSessionId])

  const testSessionAttachRef = useRef<string | null>(null)
  const resetVersionRef = useRef(testSessionResetVersion)
  useEffect(() => {
    if (testSessionResetVersion !== resetVersionRef.current) {
      resetVersionRef.current = testSessionResetVersion
      testSessionAttachRef.current = null
    }
  }, [testSessionResetVersion])

  const sessionQuery = useQuery({
    enabled: Boolean(previewSessionId),
    queryKey: [
      "solution-generate",
      "preview-test",
      "session",
      previewSessionId,
      testSessionResetVersion,
    ],
    queryFn: () => sessionsApi.getSession(previewSessionId ?? ""),
  })

  useEffect(() => {
    if (!previewSessionId) return
    if (testSessionAttachRef.current === previewSessionId) return
    testSessionAttachRef.current = previewSessionId

    let cancelled = false
    const loadTestSession = async () => {
      try {
        const [detail, turns] = await Promise.all([
          sessionsApi.getSession(previewSessionId).catch(() => null),
          sessionsApi.getSessionTurns(previewSessionId).catch(() => []),
        ])
        if (cancelled) return
        if (detail) {
          useSessionStore.getState().upsertSession(detail)
        }
        useChatStore.getState().setTurns(previewSessionId, turns)
        getSocket().attachSession(previewSessionId)

        const sessionStore = useSessionStore.getState()
        const isFresh = sessionStore.isFreshSession(previewSessionId)
        const initialMessage = detail?.solution?.initial_message
        if (isFresh && initialMessage && turns.length === 0) {
          sessionStore.setMode(previewSessionId, "executing")
          getSocket().send(previewSessionId, initialMessage, "executing")
        }
      } catch (err) {
        console.error("Failed to attach to solution test session:", err)
      }
    }
    void loadTestSession()

    return () => {
      cancelled = true
    }
  }, [previewSessionId])

  useEffect(() => {
    const frame = frameRef.current
    if (!frame) return

    const updateScale = () => {
      const rect = frame.getBoundingClientRect()
      const nextScale = Math.min(
        rect.width / PREVIEW_CANVAS_WIDTH,
        rect.height / PREVIEW_CANVAS_HEIGHT,
        1,
      )
      setScale(Number(nextScale.toFixed(4)))
    }

    updateScale()
    const observer = new ResizeObserver(updateScale)
    observer.observe(frame)
    return () => observer.disconnect()
  }, [])

  return (
    <section>
      <div className="box-border flex h-[calc(100vh-190px)] min-h-[460px] items-center justify-center p-4">
        <div
          className="box-border flex max-h-full max-w-full items-center justify-center rounded-[22px] bg-neutral-300 p-2.5 shadow-inner"
          style={{
            aspectRatio: `${PREVIEW_CANVAS_WIDTH} / ${PREVIEW_CANVAS_HEIGHT}`,
            width: `min(100%, calc((100vh - 190px) * ${PREVIEW_CANVAS_WIDTH / PREVIEW_CANVAS_HEIGHT}))`,
          }}
        >
          <div
            ref={frameRef}
            className="max-h-full max-w-full overflow-hidden rounded-xl bg-[hsl(var(--background))] outline outline-1 outline-neutral-400"
            style={{
              aspectRatio: `${PREVIEW_CANVAS_WIDTH} / ${PREVIEW_CANVAS_HEIGHT}`,
              width: "100%",
            }}
          >
            <div
              className="relative overflow-hidden"
              style={{
                width: PREVIEW_CANVAS_WIDTH * scale,
                height: PREVIEW_CANVAS_HEIGHT * scale,
              }}
            >
              <div
                className="origin-top-left overflow-hidden"
                style={{
                  width: PREVIEW_CANVAS_WIDTH,
                  height: PREVIEW_CANVAS_HEIGHT,
                  transform: `scale(${scale})`,
                }}
              >
                <PreviewRenderer
                  editorSessionId={editorSessionId}
                  previewSessionId={previewSessionId}
                  session={sessionQuery.data ?? null}
                  loading={solutionInfoQuery.isLoading || sessionQuery.isLoading}
                  error={solutionInfoQuery.error ?? sessionQuery.error}
                  refreshVersion={testSessionResetVersion}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

function PreviewRenderer({
  editorSessionId,
  previewSessionId,
  session,
  loading,
  error,
  refreshVersion,
}: {
  editorSessionId: string
  previewSessionId: string | null
  session: SessionInfo | null
  loading: boolean
  error: unknown
  refreshVersion: number
}) {
  if (loading) {
    return <PreviewMessage label="加载预览测试中..." />
  }
  if (error) {
    return <PreviewMessage label="预览测试加载失败，请稍后重试。" />
  }
  if (!previewSessionId) {
    return <PreviewMessage label="正在准备测试预览..." />
  }
  if (!session) {
    return <PreviewMessage label="测试会话还未加载完成。" />
  }
  if (!session.solution) {
    return <PreviewMessage label="当前测试会话缺少 Solution 配置。" />
  }
  const solutionId = session.solution_id ?? session.solution.id
  const previewParams = new URLSearchParams({
    file_from: editorSessionId,
    preview_embed: "1",
    v: String(refreshVersion),
  })
  const previewUrl = `/sol/${encodeURIComponent(solutionId)}/sess/${encodeURIComponent(previewSessionId)}?${previewParams.toString()}`
  return (
    <iframe
      key={`${previewSessionId}:${solutionId}:${refreshVersion}`}
      src={previewUrl}
      title="Solution 预览测试"
      className="h-full w-full border-0 bg-[hsl(var(--background))]"
    />
  )
}

function PreviewMessage({ label }: { label: string }) {
  return (
    <div className="flex h-full items-center justify-center px-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
      {label}
    </div>
  )
}
