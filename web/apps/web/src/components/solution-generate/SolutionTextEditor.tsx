import {
  CollabEditor,
  SelectionQuoteButton,
  computeFileDiff,
  useCoEditStore,
} from "@agent/collab-editor"
import {
  apiFetch,
  apiFetchText,
  getCodeLanguageFromFilename,
  useHighlightedCodeHtml,
} from "@/agent"
import { AlertCircle, Check, FileCode, FileJson, FileText, Loader2, RotateCcw, Save, X } from "lucide-react"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import { useEditorStore } from "@/stores/editor-store"
import { useQueryClient } from "@tanstack/react-query"

interface SolutionTextEditorProps {
  sessionId: string
  defaultFilePath?: string
}

function FileTypeBadge({ filePath }: { filePath: string }) {
  const fileName = filePath.split("/").pop() || filePath
  const ext = fileName.includes(".") ? fileName.split(".").pop()?.toLowerCase() : ""
  const Icon = ext === "json" ? FileJson : ext === "md" || ext === "markdown" ? FileText : FileCode
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <Icon size={13} className="shrink-0 text-[hsl(var(--muted-foreground))]/70" />
      <span className="truncate text-xs font-medium text-[hsl(var(--muted-foreground))]">
        {fileName}
      </span>
    </div>
  )
}

function SaveStatusPill({
  status,
  isDirty,
  errorMessage,
}: {
  status: "idle" | "saving" | "saved" | "error"
  isDirty: boolean
  errorMessage?: string | null
}) {
  // 状态语义：saving > error > saved > dirty > clean
  if (status === "saving") {
    return (
      <span className="inline-flex animate-pulse items-baseline gap-1.5 rounded-full border border-sky-300/60 bg-sky-100/60 px-2 py-0.5 text-[11px] font-medium text-sky-700">
        <Loader2 size={10} className="translate-y-[1px] animate-spin" />
        正在保存
      </span>
    )
  }

  if (status === "error") {
    return (
      <span
        title={errorMessage ?? undefined}
        className="inline-flex animate-in fade-in slide-in-from-left-1 items-baseline gap-1.5 rounded-full border border-rose-300/60 bg-rose-100/60 px-2 py-0.5 text-[11px] font-medium text-rose-700"
      >
        <AlertCircle size={10} strokeWidth={2.5} className="translate-y-[1px]" />
        保存失败
      </span>
    )
  }

  if (status === "saved") {
    return (
      <span className="inline-flex animate-in fade-in slide-in-from-left-1 items-baseline gap-1.5 rounded-full border border-emerald-300/50 bg-emerald-100/50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
        <Check size={10} strokeWidth={3} className="translate-y-[1px]" />
        已保存
      </span>
    )
  }

  if (isDirty) {
    return (
      <span className="inline-flex items-baseline gap-1.5 text-[11px] font-medium text-emerald-500">
        <span className="inline-block h-1.5 w-1.5 translate-y-[1px] rounded-full bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.6)]" />
        未保存
      </span>
    )
  }

  return (
    <span className="inline-flex items-baseline gap-1 px-1 text-[11px] text-[hsl(var(--muted-foreground))]/60">
      同步
    </span>
  )
}

function CodePreview({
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

export function SolutionTextEditor({ sessionId, defaultFilePath }: SolutionTextEditorProps) {
  const openedFiles = useEditorStore((state) => state.openedFiles)
  const activeFile = useEditorStore((state) => state.activeFile)
  const openFile = useEditorStore((state) => state.openFile)
  const updateContent = useEditorStore((state) => state.updateContent)
  const closeFile = useEditorStore((state) => state.closeFile)
  const setActiveFile = useEditorStore((state) => state.setActiveFile)
  const completeSave = useEditorStore((state) => state.completeSave)
  const revertToBaseline = useEditorStore((state) => state.revertToBaseline)
  const applyNormalizedContent = useEditorStore((state) => state.applyNormalizedContent)
  const setFileLoading = useEditorStore((state) => state.setFileLoading)
  const syncFileContent = useEditorStore((state) => state.syncFileContent)
  const upsertDiff = useCoEditStore((state) => state.upsertDiff)
  const removeDiff = useCoEditStore((state) => state.removeDiff)
  const addQuote = useCoEditStore((state) => state.addQuote)
  const queryClient = useQueryClient()
  const [saveStatus, setSaveStatus] = useState<"idle" | "saving" | "saved" | "error">("idle")
  const [saveError, setSaveError] = useState<string | null>(null)
  const editorContainerRef = useRef<HTMLDivElement>(null)
  const defaultFileRequestRef = useRef<string | null>(null)

  // Get files for current session
  const sessionFiles = Object.entries(openedFiles)
    .filter(([key]) => key.startsWith(`${sessionId}:`))
    .map(([, file]) => file)

  // Get current file - check if activeFile belongs to current session
  const currentFile =
    activeFile?.startsWith(`${sessionId}:`) ? openedFiles[activeFile] : null
  const defaultFileKey = defaultFilePath ? `${sessionId}:${defaultFilePath}` : null
  const defaultFile = defaultFileKey ? openedFiles[defaultFileKey] : null

  useEffect(() => {
    if (!defaultFilePath || !defaultFileKey) return
    if (currentFile && currentFile.path !== defaultFilePath) return

    if (defaultFile && !defaultFile.isLoading) {
      if (activeFile !== defaultFileKey) {
        setActiveFile(sessionId, defaultFilePath)
      }
      return
    }

    if (defaultFileRequestRef.current === defaultFileKey) return
    defaultFileRequestRef.current = defaultFileKey

    if (defaultFile) {
      setActiveFile(sessionId, defaultFilePath)
    } else {
      openFile(sessionId, defaultFilePath, "", false)
    }

    let cancelled = false
    void (async () => {
      try {
        const content = await apiFetchText(
          `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(defaultFilePath)}`,
        )
        if (!cancelled) {
          syncFileContent(sessionId, defaultFilePath, content)
        }
      } catch (error) {
        console.error("Failed to open default file:", error)
        if (!cancelled) {
          closeFile(sessionId, defaultFilePath)
        }
      } finally {
        if (defaultFileRequestRef.current === defaultFileKey) {
          defaultFileRequestRef.current = null
        }
        if (!cancelled) {
          setFileLoading(sessionId, defaultFilePath, false)
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [
    closeFile,
    currentFile,
    activeFile,
    defaultFile,
    defaultFileKey,
    defaultFilePath,
    openFile,
    sessionId,
    setActiveFile,
    setFileLoading,
    syncFileContent,
  ])

  const handleSave = useEffectEvent(async () => {
    if (!currentFile) return
    setSaveError(null)
    setSaveStatus("saving")
    try {
      const filePath = currentFile.path
      const savedContent = currentFile.content
      await apiFetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(filePath)}`,
        {
          method: "PUT",
          body: JSON.stringify({ content: savedContent }),
        },
      )
      const baseline = currentFile.conflictBaseline ?? currentFile.baseline ?? ""
      const nextDiff = computeFileDiff(baseline, savedContent, filePath)
      if (nextDiff) {
        upsertDiff(nextDiff)
      } else {
        removeDiff(filePath)
      }
      completeSave(sessionId, filePath, savedContent)
      if (filePath === "skill_data/SKILL.md") {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["skill-content", sessionId] }),
          queryClient.invalidateQueries({ queryKey: ["skill-info", sessionId] }),
          queryClient.invalidateQueries({ queryKey: ["sessions", sessionId, "skill-info"] }),
        ])
      }
      const latestFile = useEditorStore.getState().getFile(sessionId, filePath)
      if (latestFile && !latestFile.isDirty) {
        setSaveStatus("saved")
        setTimeout(() => setSaveStatus("idle"), 2000)
      } else {
        setSaveStatus("idle")
      }
    } catch (error) {
      console.error("Failed to save file:", error)
      const message = error instanceof Error ? error.message : "保存失败，请稍后重试"
      setSaveError(message)
      setSaveStatus("error")
      setTimeout(() => {
        setSaveStatus((current) => (current === "error" ? "idle" : current))
        setSaveError(null)
      }, 4000)
    }
  })

  const handleRevert = useEffectEvent(() => {
    if (!currentFile || !currentFile.isDirty) return
    revertToBaseline(sessionId, currentFile.path)
  })

  // Handle Ctrl+S keyboard shortcut
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "s") {
        e.preventDefault()
        void handleSave()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [handleSave])

  if (!currentFile) {
    return (
      <div className="flex h-full items-center justify-center text-[hsl(var(--muted-foreground))]">
        <p>选择左侧文件进行编辑</p>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col bg-[hsl(var(--background))]">
      {/* File tabs */}
      <div className="flex border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.85] px-3">
        {sessionFiles.map((file) => {
          const fileKey = `${sessionId}:${file.path}`
          const isActive = activeFile === fileKey
          const fileName = file.path.split("/").pop() || file.path
          return (
            <div
              key={fileKey}
              role="tab"
              tabIndex={0}
              onClick={() => setActiveFile(sessionId, file.path)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault()
                  setActiveFile(sessionId, file.path)
                }
              }}
              className={`group relative mt-2 flex min-w-0 items-center gap-2 rounded-t-sm border px-3 py-2 pr-7 text-sm cursor-pointer transition-colors ${
                isActive
                  ? "border-[hsl(var(--border))] border-b-[hsl(var(--background))] bg-[hsl(var(--background))] text-[hsl(var(--foreground))]"
                  : "border-transparent text-[hsl(var(--muted-foreground))] hover:border-[hsl(var(--border))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              <span className="min-w-0 truncate">{fileName}</span>
              {file.isDirty && (
                <span
                  className="shrink-0 h-1.5 w-1.5 rounded-full bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.6)]"
                  aria-label="未保存"
                />
              )}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  closeFile(sessionId, file.path)
                }}
                className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-[hsl(var(--muted-foreground))] opacity-0 transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))] focus:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))] group-hover:opacity-100"
                aria-label="关闭文件"
                title="关闭文件"
              >
                <X size={13} />
              </button>
            </div>
          )
        })}
      </div>

      {/* Editor toolbar */}
      <div className="relative flex items-center justify-between border-b border-[hsl(var(--border))]/60 bg-gradient-to-b from-[hsl(var(--muted))]/40 to-[hsl(var(--muted))]/20 px-4 py-2 backdrop-blur-sm">
        <div className="flex min-w-0 items-center gap-2">
          <FileTypeBadge filePath={currentFile.path} />
          <SaveStatusPill
            status={saveStatus}
            isDirty={currentFile.isDirty}
            errorMessage={saveError}
          />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <kbd className="hidden items-center gap-0.5 rounded border border-[hsl(var(--border))]/60 bg-[hsl(var(--background))]/60 px-1.5 py-0.5 font-mono text-[10px] text-[hsl(var(--muted-foreground))] sm:inline-flex">
            <span>{typeof navigator !== "undefined" && /Mac/i.test(navigator.platform) ? "⌘" : "Ctrl"}</span>
            <span>+</span>
            <span>S</span>
          </kbd>
          <button
            type="button"
            onClick={handleSave}
            disabled={!currentFile.isDirty || saveStatus === "saving"}
            className="group/save inline-flex items-center gap-1.5 rounded-lg bg-sky-200 px-3 py-1.5 text-xs font-medium text-slate-700 shadow-sm transition-all duration-200 ease-out hover:-translate-y-px hover:bg-sky-300 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/60 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:translate-y-0 disabled:bg-sky-200/40 disabled:text-slate-400 disabled:shadow-none disabled:hover:bg-sky-200/40"
          >
            {saveStatus === "saving" ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <Save
                size={13}
                className="transition-transform duration-200 group-hover/save:scale-110"
              />
            )}
            <span>{saveStatus === "saving" ? "保存中" : "保存"}</span>
          </button>
          <button
            type="button"
            onClick={handleRevert}
            disabled={!currentFile.isDirty}
            title="放弃本次编辑，恢复到已保存版本"
            className="group/revert inline-flex items-center gap-1.5 rounded-lg border border-[hsl(var(--border))]/60 bg-[hsl(var(--background))]/40 px-3 py-1.5 text-xs font-medium text-[hsl(var(--muted-foreground))] transition-all duration-200 ease-out hover:-translate-y-px hover:border-rose-300 hover:bg-rose-50 hover:text-rose-600 hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-300/60 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:translate-y-0 disabled:border-[hsl(var(--border))]/40 disabled:bg-transparent disabled:text-[hsl(var(--muted-foreground))]/40 disabled:shadow-none disabled:hover:border-[hsl(var(--border))]/40 disabled:hover:bg-transparent disabled:hover:text-[hsl(var(--muted-foreground))]/40"
          >
            <RotateCcw
              size={12}
              className="transition-transform duration-300 group-hover/revert:-rotate-180"
            />
            <span>取消编辑</span>
          </button>
        </div>
      </div>

      {/* Editor content */}
      <div ref={editorContainerRef} className="relative min-h-0 flex-1">
        <CollabEditor
          content={currentFile.content}
          onChange={(content) => updateContent(sessionId, currentFile.path, content)}
          filePath={currentFile.path}
          isLoading={currentFile.isLoading}
          placeholder="等待内容加载..."
          renderCodePreview={(input) => <CodePreview {...input} />}
          onQuote={addQuote}
          onBaselineNormalized={(normalized, source) => applyNormalizedContent(sessionId, currentFile.path, source, normalized)}
        />
        <SelectionQuoteButton
          containerRef={editorContainerRef}
          filePath={currentFile.path}
          onQuote={addQuote}
        />
      </div>
    </div>
  )
}
