import {
  CollabEditor,
  SelectionQuoteButton,
  computeFileDiff,
  useCoEditStore,
} from "@agent/collab-editor"
import {
  apiFetch,
  getCodeLanguageFromFilename,
  useHighlightedCodeHtml,
} from "@/agent"
import { Save, X } from "lucide-react"
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react"
import { toast } from "sonner"
import { type OpenedFile, useEditorStore } from "@/stores/editor-store"
import { useQueryClient } from "@tanstack/react-query"
import { queryKeys } from "@/lib/query-keys"
import { fetchSessionFileText, setSessionFileText } from "@/lib/session-file-query"

export type EditorSaveStatus = "idle" | "saving" | "saved" | "error"

/** 工具栏插槽拿到的编辑状态：技能编辑器用下面的默认工具栏，方案编辑器传自己的。 */
export interface TextEditorToolbarState {
  file: OpenedFile
  saveStatus: EditorSaveStatus
  saveError: string | null
  save: () => void
  revert: () => void
}

interface TextEditorProps {
  sessionId: string
  defaultFilePath?: string
  /** 不传时用技能编辑器的工具栏，保存失败弹 toast；传了由调用方自己展示保存状态。 */
  renderToolbar?: (state: TextEditorToolbarState) => ReactNode
  /** 文件标签页上的「未保存」标记。 */
  dirtyMark?: ReactNode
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
      <div className="flex min-h-full items-start p-4 text-sm text-muted-foreground">
        {placeholder}
      </div>
    )
  }

  return (
    <pre
      className={[
        "min-h-full overflow-auto bg-background p-4 font-mono text-[13px]",
        "leading-6 text-foreground",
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

function SkillEditorToolbar({ file, saveStatus, save }: TextEditorToolbarState) {
  return (
    <div className="flex items-center justify-between border-b border-border bg-[hsl(var(--muted))/0.85] px-4 py-2">
      <div className="text-xs text-muted-foreground">
        {file.path}
        {file.isDirty && <span className="ml-2 text-emerald-400">未保存</span>}
      </div>
      <div className="flex items-center gap-2">
        {saveStatus === "saved" && (
          <span className="text-xs text-emerald-400">已保存</span>
        )}
        <button
          type="button"
          onClick={save}
          disabled={!file.isDirty || saveStatus === "saving"}
          className="flex items-center gap-1 rounded-md bg-[hsl(var(--studio-primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--studio-primary-fg))] transition-colors hover:bg-[hsl(var(--studio-primary-hover))] disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Save size={14} />
          {saveStatus === "saving" ? "保存中..." : "保存"}
        </button>
      </div>
    </div>
  )
}

const DEFAULT_DIRTY_MARK = <span className="shrink-0 text-emerald-400">●</span>

/**
 * 会话工作区文件的文本编辑器：技能编辑器与方案编辑器共用这一份（打开默认文件、标签页、
 * 保存、Ctrl+S、放弃编辑），差别只在工具栏与未保存标记。
 */
export function TextEditor({
  sessionId,
  defaultFilePath,
  renderToolbar,
  dirtyMark = DEFAULT_DIRTY_MARK,
}: TextEditorProps) {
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
  const [saveStatus, setSaveStatus] = useState<EditorSaveStatus>("idle")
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
      openFile(sessionId, defaultFilePath, "", true)
    }

    // fetch 不绑定 effect cleanup:openFile/setActiveFile 会改 store 触发本 effect 重跑,
    // 若用 cleanup 的 cancelled 标记取消,会误杀这次正在进行的 fetch,导致内容永远加载
    // 不出来(竞态——表现为进文本编辑卡在「等待内容加载」,手动点一次文件才好)。
    // 改用 defaultFileRequestRef 守卫:fetch 完成时只要这次请求仍是当前请求(ref 未被
    // 别的文件/会话抢占)就应用结果;会话切换会改写 ref,旧请求结果自然被丢弃。
    void (async () => {
      try {
        const content = await fetchSessionFileText(sessionId, defaultFilePath)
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
      // 只读展示（技能可视化等）读同一份缓存：写入已保存内容，不必重拉。
      setSessionFileText(sessionId, filePath, savedContent)
      if (filePath === "skill_data/SKILL.md") {
        await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.skillInfo(sessionId) })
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
      if (!renderToolbar) {
        // 默认工具栏没有失败态，用 toast 告诉用户。
        toast.error("保存失败")
        setSaveStatus("idle")
        return
      }
      setSaveError(error instanceof Error ? error.message : "保存失败，请稍后重试")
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
      <div className="flex h-full items-center justify-center text-muted-foreground">
        <p>选择左侧文件进行编辑</p>
      </div>
    )
  }

  const toolbarState: TextEditorToolbarState = {
    file: currentFile,
    saveStatus,
    saveError,
    save: () => void handleSave(),
    revert: () => handleRevert(),
  }

  return (
    <div className="flex h-full flex-col bg-background">
      {/* 文件标签页：标签里嵌着关闭按钮，Radix Tabs 的触发器不能再套按钮，这里保留带 role="tab" 与键盘操作的自绘实现 */}
      <div className="flex border-b border-border bg-[hsl(var(--muted))/0.85] px-3">
        {sessionFiles.map((file) => {
          const fileKey = `${sessionId}:${file.path}`
          const isActive = activeFile === fileKey
          const fileName = file.path.split("/").pop() || file.path
          return (
            <div
              key={fileKey}
              role="tab"
              tabIndex={0}
              aria-selected={isActive}
              onClick={() => setActiveFile(sessionId, file.path)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault()
                  setActiveFile(sessionId, file.path)
                }
              }}
              className={`group relative mt-2 flex min-w-0 items-center gap-2 rounded-t-sm border px-3 py-2 pr-7 text-sm cursor-pointer transition-colors ${
                isActive
                  ? "border-border border-b-background bg-background text-foreground"
                  : "border-transparent text-muted-foreground hover:border-border hover:text-foreground"
              }`}
            >
              <span className="min-w-0 truncate">{fileName}</span>
              {file.isDirty && dirtyMark}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  closeFile(sessionId, file.path)
                }}
                className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground opacity-0 [@media(hover:none)]:opacity-100 transition-colors hover:bg-muted hover:text-foreground focus:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
                aria-label="关闭文件"
                title="关闭文件"
              >
                <X size={13} />
              </button>
            </div>
          )
        })}
      </div>

      {renderToolbar ? renderToolbar(toolbarState) : <SkillEditorToolbar {...toolbarState} />}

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
