import { CollabEditor, SelectionQuoteButton, type QuotePayload } from "@agent/collab-editor"
import {
  apiFetch,
  getAuthedUrl,
  type PreviewTarget,
  useSessionStore,
  useUiBridgeStore,
  useUiStore,
} from "@/agent"
import { Loader2, MessageSquareQuote, Pencil, Save } from "lucide-react"
import { Suspense, lazy, useEffect, useEffectEvent, useRef } from "react"
import { toast } from "sonner"

const MonacoCodeView = lazy(async () => ({
  default: (await import("./MonacoCodeView")).MonacoCodeView,
}))

export interface TextArtifactDraftState {
  draftContent: string
  baselineContent: string
  isDirty: boolean
  isEditing: boolean
  saveStatus: "idle" | "saving" | "saved"
}

interface TextArtifactViewProps {
  target: PreviewTarget
  state: TextArtifactDraftState
  onStateChange: (nextState: TextArtifactDraftState) => void
  /** 预览/代码切换由文件区顶栏接管（普通聊天）；其余场景保留编辑器内置切换器。 */
  modeControlledByTabBar?: boolean
  compactLayout?: boolean
}

function isAbsoluteAssetUrl(rawSrc: string): boolean {
  const lower = rawSrc.toLowerCase()
  return (
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("//") ||
    lower.startsWith("data:") ||
    lower.startsWith("blob:") ||
    lower.startsWith("mailto:") ||
    lower.startsWith("tel:") ||
    lower.startsWith("#")
  )
}

function splitSuffix(rawPath: string): { path: string; suffix: string } {
  const queryIndex = rawPath.indexOf("?")
  const hashIndex = rawPath.indexOf("#")
  const splitAt =
    queryIndex === -1
      ? hashIndex
      : hashIndex === -1
        ? queryIndex
        : Math.min(queryIndex, hashIndex)
  if (splitAt === -1) {
    return { path: rawPath, suffix: "" }
  }
  return { path: rawPath.slice(0, splitAt), suffix: rawPath.slice(splitAt) }
}

function normalizeWorkspacePath(path: string): string {
  const segments = path.split("/")
  const stack: string[] = []
  for (const segment of segments) {
    if (!segment || segment === ".") {
      continue
    }
    if (segment === "..") {
      stack.pop()
      continue
    }
    stack.push(segment)
  }
  return stack.join("/")
}

function resolveMarkdownAssetUrl(rawSrc: string, filePath: string, sessionId: string | null): string {
  const trimmed = rawSrc.trim()
  if (!trimmed || isAbsoluteAssetUrl(trimmed) || trimmed.startsWith("/api/")) {
    return rawSrc
  }
  if (!sessionId) {
    return rawSrc
  }

  const { path: rawPath, suffix } = splitSuffix(trimmed)
  let decodedPath = rawPath
  try {
    decodedPath = decodeURIComponent(rawPath)
  } catch {
    decodedPath = rawPath
  }

  const baseDirIndex = filePath.lastIndexOf("/")
  const baseDir = baseDirIndex >= 0 ? filePath.slice(0, baseDirIndex + 1) : ""
  const joinedPath = decodedPath.startsWith("/") ? decodedPath.slice(1) : `${baseDir}${decodedPath}`
  const normalizedPath = normalizeWorkspacePath(joinedPath)
  if (!normalizedPath) {
    return rawSrc
  }

  const hashIndex = suffix.indexOf("#")
  const querySuffix = hashIndex === -1 ? suffix : suffix.slice(0, hashIndex)
  const hashSuffix = hashIndex === -1 ? "" : suffix.slice(hashIndex)
  const authedUrl = getAuthedUrl(
    `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(normalizedPath)}${querySuffix}`,
  )
  return `${authedUrl}${hashSuffix}`
}

function getFileName(target: PreviewTarget, filePath: string) {
  return target.title?.trim() || filePath.split("/").pop() || filePath
}

function CodeArtifactPreview({
  content,
  filePath,
  placeholder,
  compact = false,
}: {
  content: string
  filePath: string
  placeholder: string
  compact?: boolean
}) {
  // 代码预览用 Monaco（VSCode 同款内核）：行号、缩进竖线、括号对、折叠都由它原生提供。
  return (
    <Suspense
      fallback={
        <div className="flex h-full items-center justify-center text-xs text-[hsl(var(--muted-foreground))]">
          加载中...
        </div>
      }
    >
      <MonacoCodeView
        content={content}
        filePath={filePath}
        placeholder={placeholder}
        compact={compact}
      />
    </Suspense>
  )
}

export function TextArtifactView({
  target,
  state,
  onStateChange,
  modeControlledByTabBar = false,
  compactLayout = false,
}: TextArtifactViewProps) {
  const activeSessionId = useSessionStore((sessionState) => sessionState.activeSessionId)
  const addPendingContext = useUiBridgeStore((bridgeState) => bridgeState.addPendingContext)
  const upsertArtifact = useUiStore((uiState) => uiState.upsertArtifact)
  const filePreviewMode = useUiStore((uiState) => uiState.filePreviewMode)
  const setFilePreviewMode = useUiStore((uiState) => uiState.setFilePreviewMode)
  const editorContainerRef = useRef<HTMLDivElement>(null)
  const saveResetTimerRef = useRef<number | null>(null)
  const stateRef = useRef(state)

  const filePath = target.key ?? target.title ?? "未命名文件"
  const fileName = getFileName(target, filePath)
  const canEdit = Boolean(target.key)
  const canQuote = Boolean(activeSessionId)
  const currentContent = state.draftContent
  const editDisabledReason = canEdit ? undefined : "当前预览未关联工作区文件，无法编辑或保存"
  const quoteDisabledReason = canQuote ? undefined : "当前没有活跃会话，无法引用到对话"

  useEffect(() => {
    stateRef.current = state
  }, [state])

  useEffect(() => {
    return () => {
      if (saveResetTimerRef.current !== null) {
        window.clearTimeout(saveResetTimerRef.current)
      }
    }
  }, [])

  const clearSaveResetTimer = useEffectEvent(() => {
    if (saveResetTimerRef.current !== null) {
      window.clearTimeout(saveResetTimerRef.current)
      saveResetTimerRef.current = null
    }
  })

  const scheduleSaveReset = useEffectEvent(() => {
    clearSaveResetTimer()
    saveResetTimerRef.current = window.setTimeout(() => {
      const latestState = stateRef.current
      if (latestState.saveStatus !== "saved") {
        return
      }
      onStateChange({
        ...latestState,
        saveStatus: "idle",
      })
    }, 2000)
  })

  const handleContentChange = useEffectEvent((nextContent: string) => {
    const latestState = stateRef.current
    clearSaveResetTimer()
    onStateChange({
      ...latestState,
      draftContent: nextContent,
      isDirty: nextContent !== latestState.baselineContent,
      saveStatus: latestState.saveStatus === "saving" ? "saving" : "idle",
    })
  })

  const handleBaselineNormalized = useEffectEvent((normalizedContent: string) => {
    const latestState = stateRef.current
    if (latestState.isDirty) {
      return
    }

    const shouldSyncDraft = latestState.draftContent === latestState.baselineContent
    onStateChange({
      ...latestState,
      draftContent: shouldSyncDraft ? normalizedContent : latestState.draftContent,
      baselineContent: normalizedContent,
      isDirty: false,
    })
  })

  const handleQuoteFile = useEffectEvent(() => {
    if (!activeSessionId) {
      return
    }

    const root = editorContainerRef.current
    const selection = typeof window !== "undefined" ? window.getSelection() : null
    if (root && selection && selection.rangeCount > 0 && !selection.isCollapsed) {
      const { anchorNode, focusNode } = selection
      if (
        anchorNode &&
        focusNode &&
        root.contains(anchorNode) &&
        root.contains(focusNode)
      ) {
        const selectedText = selection.toString().trim()
        if (selectedText) {
          addPendingContext(activeSessionId, {
            label: `${fileName} · 选段`,
            content: selectedText,
          })
          selection.removeAllRanges()
          return
        }
      }
    }

    addPendingContext(activeSessionId, {
      label: fileName,
      content: stateRef.current.draftContent,
    })
  })

  const handleQuoteSelection = useEffectEvent((payload: QuotePayload) => {
    if (!activeSessionId) {
      return
    }

    addPendingContext(activeSessionId, {
      label: `${fileName} · 选段`,
      content: payload.text,
    })
  })

  const handleSave = useEffectEvent(async () => {
    if (!activeSessionId || !target.key) {
      return
    }

    const savingSnapshot = stateRef.current
    if (!savingSnapshot.isDirty || savingSnapshot.saveStatus === "saving") {
      return
    }

    clearSaveResetTimer()
    onStateChange({
      ...savingSnapshot,
      saveStatus: "saving",
    })

    const savedContent = savingSnapshot.draftContent

    try {
      await apiFetch(
        `/api/sessions/${encodeURIComponent(activeSessionId)}/files/${encodeURIComponent(target.key)}`,
        {
          method: "PUT",
          body: JSON.stringify({ content: savedContent }),
        },
      )

      upsertArtifact(
        {
          ...target,
          content: savedContent,
        },
        { reveal: false, activate: false },
      )

      const latestState = stateRef.current
      const saveCompleted = latestState.draftContent === savedContent
      const nextState: TextArtifactDraftState = {
        ...latestState,
        baselineContent: savedContent,
        isDirty: !saveCompleted,
        saveStatus: saveCompleted ? "saved" : "idle",
      }

      onStateChange(nextState)

      if (saveCompleted) {
        scheduleSaveReset()
      }
    } catch (error) {
      console.error("Failed to save preview file:", error)
      toast.error((error as Error).message || "保存失败")
      onStateChange({
        ...stateRef.current,
        saveStatus: "idle",
      })
    }
  })

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault()
        void handleSave()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [handleSave])

  const headerStatus = (
    <>
      {state.isDirty ? <span className="text-emerald-400">未保存</span> : null}
      {state.saveStatus === "saved" ? (
        <span className="text-emerald-400">已保存</span>
      ) : null}
    </>
  )

  // 图标按钮 + title 提示：窄面板下不再折行堆叠；行高压缩保持单行。
  const previewActionButtonClass =
    "grid h-7 w-7 place-items-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-40"

  const headerActions = (
    <>
      <button
        type="button"
        onClick={() => {
          const entering = !stateRef.current.isEditing
          // 顶栏受控场景下，预览页签没有可编辑区域：进入编辑时同步切到源码（代码页签）。
          if (entering && modeControlledByTabBar) {
            setFilePreviewMode("source")
          }
          onStateChange({
            ...stateRef.current,
            isEditing: entering,
          })
        }}
        disabled={!canEdit}
        title={editDisabledReason ?? (state.isEditing ? "退出编辑" : "编辑文件")}
        aria-label={state.isEditing ? "退出编辑" : "编辑文件"}
        aria-pressed={state.isEditing}
        className={
          // 编辑中：同一支笔高亮显示（斜杠笔会被误读成"禁止编辑"）。
          state.isEditing
            ? "grid h-7 w-7 place-items-center rounded-md bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))] transition-colors hover:bg-[hsl(var(--primary))]/15"
            : previewActionButtonClass
        }
      >
        <Pencil size={14} />
      </button>
      <button
        type="button"
        onClick={() => void handleSave()}
        disabled={!target.key || !activeSessionId || !state.isDirty || state.saveStatus === "saving"}
        title={target.key ? "保存（Ctrl+S）" : editDisabledReason}
        aria-label="保存"
        className={
          state.isDirty
            ? "grid h-7 w-7 place-items-center rounded-md bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
            : previewActionButtonClass
        }
      >
        {state.saveStatus === "saving" ? (
          <Loader2 size={14} className="animate-spin" />
        ) : (
          <Save size={14} />
        )}
      </button>
      <button
        type="button"
        onClick={handleQuoteFile}
        disabled={!canQuote}
        title={quoteDisabledReason ?? "引用到对话（选中文字则引用选段）"}
        aria-label="引用到对话"
        className={previewActionButtonClass}
      >
        <MessageSquareQuote size={14} />
      </button>
    </>
  )

  return (
    <div ref={editorContainerRef} className="relative flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      <CollabEditor
        content={currentContent}
        onChange={handleContentChange}
        filePath={filePath}
        mode={modeControlledByTabBar ? filePreviewMode : undefined}
        onModeChange={
          modeControlledByTabBar
            ? (nextMode) => {
                if (nextMode === "preview" || nextMode === "source") setFilePreviewMode(nextMode)
              }
            : undefined
        }
        readOnly={!state.isEditing}
        placeholder="文件内容为空"
        resolvePreviewAssetUrl={(assetUrl, previewFilePath) =>
          resolveMarkdownAssetUrl(assetUrl, previewFilePath, activeSessionId)
        }
        renderCodePreview={(input) => <CodeArtifactPreview {...input} compact={compactLayout} />}
        onQuote={handleQuoteSelection}
        onBaselineNormalized={handleBaselineNormalized}
        headerStatus={headerStatus}
        headerActions={headerActions}
      />
      {canQuote ? (
        <SelectionQuoteButton
          containerRef={editorContainerRef}
          filePath={filePath}
          onQuote={handleQuoteSelection}
        />
      ) : null}
    </div>
  )
}
