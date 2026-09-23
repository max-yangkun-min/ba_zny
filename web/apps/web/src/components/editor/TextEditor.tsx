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
import { Save, X } from "lucide-react"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import { useEditorStore } from "@/stores/editor-store"
import { useQueryClient } from "@tanstack/react-query"

interface TextEditorProps {
  sessionId: string
  defaultFilePath?: string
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

export function TextEditor({ sessionId, defaultFilePath }: TextEditorProps) {
  const openedFiles = useEditorStore((state) => state.openedFiles)
  const activeFile = useEditorStore((state) => state.activeFile)
  const openFile = useEditorStore((state) => state.openFile)
  const updateContent = useEditorStore((state) => state.updateContent)
  const closeFile = useEditorStore((state) => state.closeFile)
  const setActiveFile = useEditorStore((state) => state.setActiveFile)
  const completeSave = useEditorStore((state) => state.completeSave)
  const applyNormalizedContent = useEditorStore((state) => state.applyNormalizedContent)
  const setFileLoading = useEditorStore((state) => state.setFileLoading)
  const syncFileContent = useEditorStore((state) => state.syncFileContent)
  const upsertDiff = useCoEditStore((state) => state.upsertDiff)
  const removeDiff = useCoEditStore((state) => state.removeDiff)
  const addQuote = useCoEditStore((state) => state.addQuote)
  const queryClient = useQueryClient()
  const [saveStatus, setSaveStatus] = useState<"idle" | "saving" | "saved">("idle")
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
      openFile(sessionId, defaultFilePath, "", true)
    }

    // fetch 不绑定 effect cleanup:openFile/setActiveFile 会改 store 触发本 effect 重跑,
    // 若用 cleanup 的 cancelled 标记取消,会误杀这次正在进行的 fetch,导致内容永远加载
    // 不出来(竞态——表现为进文本编辑卡在「等待内容加载」,手动点一次文件才好)。
    // 改用 defaultFileRequestRef 守卫:fetch 完成时只要这次请求仍是当前请求(ref 未被
    // 别的文件/会话抢占)就应用结果;会话切换会改写 ref,旧请求结果自然被丢弃。
    void (async () => {
      try {
        const content = await apiFetchText(
          `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(defaultFilePath)}`,
        )
        if (defaultFileRequestRef.current === defaultFileKey) {
          syncFileContent(sessionId, defaultFilePath, content)
        }
      } catch (error) {
        console.error("Failed to open default file:", error)
        if (defaultFileRequestRef.current === defaultFileKey) {
          closeFile(sessionId, defaultFilePath)
        }
      } finally {
        if (defaultFileRequestRef.current === defaultFileKey) {
          defaultFileRequestRef.current = null
          setFileLoading(sessionId, defaultFilePath, false)
        }
      }
    })()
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
      alert("保存失败")
      setSaveStatus("idle")
    }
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
              {file.isDirty && <span className="shrink-0 text-emerald-400">●</span>}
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
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.85] px-4 py-2">
        <div className="text-xs text-[hsl(var(--muted-foreground))]">
          {currentFile.path}
          {currentFile.isDirty && <span className="ml-2 text-emerald-400">未保存</span>}
        </div>
        <div className="flex items-center gap-2">
          {saveStatus === "saved" && (
            <span className="text-xs text-emerald-400">已保存</span>
          )}
          <button
            type="button"
            onClick={handleSave}
            disabled={!currentFile.isDirty || saveStatus === "saving"}
            className="flex items-center gap-1 rounded-md bg-[hsl(var(--studio-primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--studio-primary-fg))] transition-colors hover:bg-[hsl(var(--studio-primary-hover))] disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Save size={14} />
            {saveStatus === "saving" ? "保存中..." : "保存"}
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
