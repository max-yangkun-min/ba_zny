import { CollabEditor, SelectionQuoteButton, type QuotePayload } from "@agent/collab-editor"
import {
  apiFetch,
  type PreviewTarget,
  useSessionStore,
  useUiBridgeStore,
  useUiStore,
} from "@/agent"
import { Loader2, MessageSquareQuote, Pencil, Save } from "lucide-react"
import { Suspense, useEffect, useEffectEvent, useRef } from "react"
import { createPortal } from "react-dom"
import { toast } from "sonner"
import { resolveSessionMarkdownAssetUrl } from "../../agent/lib/markdown-asset-url"
import { LazyMonacoCodeView } from "./preview-loaders"
import { usePreviewHeaderToolsHost } from "./preview-header-slot"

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
  modeControlledByTabBar?: boolean
  compactLayout?: boolean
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
  return (
    <Suspense
      fallback={
        <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
          加载中...
        </div>
      }
    >
      <LazyMonacoCodeView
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
  const headerToolsHost = usePreviewHeaderToolsHost()
  const portalToPreviewHeader = modeControlledByTabBar && headerToolsHost !== null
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

  const handleBaselineNormalized = useEffectEvent((normalizedContent: string, sourceContent: string) => {
    const latestState = stateRef.current
    if (latestState.draftContent !== sourceContent) {
      return
    }
    const baselineContent = latestState.isDirty ? latestState.baselineContent : normalizedContent
    onStateChange({
      ...latestState,
      draftContent: normalizedContent,
      baselineContent,
      isDirty: normalizedContent !== baselineContent,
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
      {state.isDirty ? <span className="px-1 text-[11px] font-medium text-amber-600 dark:text-amber-400">未保存</span> : null}
      {state.saveStatus === "saved" ? (
        <span className="px-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">已保存</span>
      ) : null}
    </>
  )

  const previewActionButtonClass =
    "grid h-7 w-7 place-items-center rounded-[7px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"

  const headerActions = (
    <>
      <button
        type="button"
        onClick={() => {
          const entering = !stateRef.current.isEditing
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
          state.isEditing
            ? "grid h-7 w-7 place-items-center rounded-md bg-primary/10 text-primary transition-colors hover:bg-primary/15"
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
            ? "grid h-7 w-7 place-items-center rounded-md bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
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
    <div ref={editorContainerRef} className="relative flex h-full min-h-0 flex-col bg-background">
      {portalToPreviewHeader && headerToolsHost
        ? createPortal(
            <div className="flex items-center gap-0.5 text-xs">
              {headerStatus}
              {headerActions}
            </div>,
            headerToolsHost,
          )
        : null}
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
          resolveSessionMarkdownAssetUrl(assetUrl, activeSessionId, previewFilePath)
        }
        renderCodePreview={(input) => <CodeArtifactPreview {...input} compact={compactLayout} />}
        onQuote={handleQuoteSelection}
        onBaselineNormalized={handleBaselineNormalized}
        hideHeader={portalToPreviewHeader}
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
