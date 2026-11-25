import {
  CollabEditor,
  type CollabEditorMode,
  EditorModeSwitch,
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
  renderToolbar?: (state: TextEditorToolbarState) => ReactNode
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

function SkillEditorActions({ file, saveStatus, save }: TextEditorToolbarState) {
  return (
    <>
      {file.isDirty ? (
        <span className="text-xs text-amber-600">未保存</span>
      ) : saveStatus === "saved" ? (
        <span className="text-xs text-emerald-500">已保存</span>
      ) : null}
      <button
        type="button"
        onClick={save}
        disabled={!file.isDirty || saveStatus === "saving"}
        title="保存（⌘S）"
        className="flex items-center gap-1 rounded-md bg-[hsl(var(--studio-primary))] px-3 py-1 text-xs font-medium text-[hsl(var(--studio-primary-fg))] transition-colors hover:bg-[hsl(var(--studio-primary-hover))] disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <Save size={13} />
        {saveStatus === "saving" ? "保存中..." : "保存"}
      </button>
    </>
  )
}

// ponytail: 所见即所得会改写 Markdown(表格压成一行、待办框/HTML 被转义),技能编辑器只给预览和源码
const SKILL_EDITOR_MODES: CollabEditorMode[] = ["preview", "source"]

const DEFAULT_DIRTY_MARK = <span className="shrink-0 text-emerald-400">●</span>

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
  // 没有自定义工具栏时模式切换和保存并进文件标签行，编辑器自己的顶栏收起
  const [mode, setMode] = useState<CollabEditorMode>("preview")

  const sessionFiles = Object.entries(openedFiles)
    .filter(([key]) => key.startsWith(`${sessionId}:`))
    .map(([, file]) => file)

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

  const currentPath = currentFile?.path
  // biome-ignore lint/correctness/useExhaustiveDependencies: 换文件回到预览，和编辑器自管模式时一致
  useEffect(() => {
    setMode("preview")
  }, [currentPath])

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
        toast.error("保存失败", { description: error instanceof Error ? error.message : undefined })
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
          // 默认文件(技能的 SKILL.md)固定在第一位：关掉也会被重新打开，干脆不给关闭按钮
          const pinned = file.path === defaultFilePath
          return (
            <div
              key={fileKey}
              role="tab"
              tabIndex={0}
              aria-selected={isActive}
              title={file.path}
              onClick={() => setActiveFile(sessionId, file.path)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault()
                  setActiveFile(sessionId, file.path)
                }
              }}
              className={`group relative mt-2 flex min-w-0 items-center gap-2 rounded-t-sm border px-3 py-2 ${pinned ? "" : "pr-7"} text-sm cursor-pointer transition-colors ${
                isActive
                  ? "border-border border-b-background bg-background text-foreground"
                  : "border-transparent text-muted-foreground hover:border-border hover:text-foreground"
              }`}
            >
              <span className="min-w-0 truncate">{fileName}</span>
              {file.isDirty && dirtyMark}
              {pinned ? null : <button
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
              </button>}
            </div>
          )
        })}
        {renderToolbar ? null : (
          <div className="ml-auto flex shrink-0 items-center gap-2 self-center py-1.5 pl-3">
            <EditorModeSwitch
              modes={SKILL_EDITOR_MODES}
              mode={mode}
              onModeChange={setMode}
              labels={{ source: "编辑" }}
              icons={{ source: "wysiwyg" }}
            />
            <SkillEditorActions {...toolbarState} />
          </div>
        )}
      </div>

      {renderToolbar ? renderToolbar(toolbarState) : null}

      <div ref={editorContainerRef} className="relative min-h-0 flex-1">
        <CollabEditor
          content={currentFile.content}
          onChange={(content) => updateContent(sessionId, currentFile.path, content)}
          filePath={currentFile.path}
          isLoading={currentFile.isLoading}
          placeholder="等待内容加载..."
          {...(renderToolbar ? {} : { mode, onModeChange: setMode, hideHeader: true })}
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
