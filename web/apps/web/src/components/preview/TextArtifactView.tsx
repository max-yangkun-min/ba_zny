import { CollabEditor, SelectionQuoteButton, type QuotePayload } from "@agent/collab-editor"
import {
  apiFetch,
  getCodeLanguageFromFilename,
  getAuthedUrl,
  type PreviewTarget,
  useSessionStore,
  useHighlightedCodeHtml,
  useUiBridgeStore,
  useUiStore,
} from "@blade-hq/agent-kit/react"
import { Save } from "lucide-react"
import { useEffect, useEffectEvent, useRef } from "react"
import { toast } from "sonner"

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
}: {
  content: string
  filePath: string
  placeholder: string
}) {
  const language = getCodeLanguageFromFilename(filePath)
  const { highlightedHtml } = useHighlightedCodeHtml(content, language)

  if (!content.trim()) {
    return (
      <div className="flex min-h-full items-start p-4 text-sm text-[hsl(var(--muted-foreground))]">
        {placeholder}
      </div>
    )
  }

  return (
    <pre
      className={[
        "min-h-full overflow-auto bg-[hsl(var(--background))] p-4 font-mono text-[13px]",
        "leading-6 text-[hsl(var(--foreground))]",
        language ? "whitespace-pre" : "whitespace-pre-wrap break-words",
      ].join(" ")}
    >
      {highlightedHtml ? (
        <code
          className="shiki block font-mono"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: syntax highlighting output is generated locally
          dangerouslySetInnerHTML={{ __html: highlightedHtml }}
        />
      ) : (
        <code className="font-mono">{content}</code>
      )}
    </pre>
  )
}

export function TextArtifactView({ target, state, onStateChange }: TextArtifactViewProps) {
  const activeSessionId = useSessionStore((sessionState) => sessionState.activeSessionId)
  const addPendingContext = useUiBridgeStore((bridgeState) => bridgeState.addPendingContext)
  const upsertArtifact = useUiStore((uiState) => uiState.upsertArtifact)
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

  const headerActions = (
    <>
      <button
        type="button"
        onClick={() =>
          onStateChange({
            ...stateRef.current,
            isEditing: !stateRef.current.isEditing,
          })
        }
        disabled={!canEdit}
        title={editDisabledReason}
        className="rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {state.isEditing ? "只读" : "编辑"}
      </button>
      <button
        type="button"
        onClick={() => void handleSave()}
        disabled={!target.key || !activeSessionId || !state.isDirty || state.saveStatus === "saving"}
        title={target.key ? quoteDisabledReason : editDisabledReason}
        className="inline-flex items-center gap-1 rounded-md bg-[hsl(var(--studio-primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--studio-primary-fg))] transition-colors hover:bg-[hsl(var(--studio-primary-hover))] disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Save size={14} />
        {state.saveStatus === "saving" ? "保存中..." : "保存"}
      </button>
      <button
        type="button"
        onClick={handleQuoteFile}
        disabled={!canQuote}
        title={quoteDisabledReason}
        className="rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:cursor-not-allowed disabled:opacity-50"
      >
        引用到对话
      </button>
    </>
  )

  return (
    <div ref={editorContainerRef} className="relative flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      <CollabEditor
        content={currentContent}
        onChange={handleContentChange}
        filePath={filePath}
        readOnly={!state.isEditing}
        placeholder="文件内容为空"
        resolvePreviewAssetUrl={(assetUrl, previewFilePath) =>
          resolveMarkdownAssetUrl(assetUrl, previewFilePath, activeSessionId)
        }
        renderCodePreview={(input) => <CodeArtifactPreview {...input} />}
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
