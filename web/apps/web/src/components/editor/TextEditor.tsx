import { apiFetch } from "@agent/core"
import { Save, X } from "lucide-react"
import { useEffect, useEffectEvent, useState } from "react"
import { useEditorStore } from "@/stores/editor-store"

interface TextEditorProps {
  sessionId: string
}

export function TextEditor({ sessionId }: TextEditorProps) {
  const openedFiles = useEditorStore((state) => state.openedFiles)
  const activeFile = useEditorStore((state) => state.activeFile)
  const updateContent = useEditorStore((state) => state.updateContent)
  const closeFile = useEditorStore((state) => state.closeFile)
  const setActiveFile = useEditorStore((state) => state.setActiveFile)
  const clearDirty = useEditorStore((state) => state.clearDirty)
  const [saveStatus, setSaveStatus] = useState<"idle" | "saving" | "saved">("idle")

  // Get files for current session
  const sessionFiles = Object.entries(openedFiles)
    .filter(([key]) => key.startsWith(`${sessionId}:`))
    .map(([, file]) => file)

  // Get current file - check if activeFile belongs to current session
  const currentFile =
    activeFile?.startsWith(`${sessionId}:`) ? openedFiles[activeFile] : null

  const handleSave = useEffectEvent(async () => {
    if (!currentFile) return
    setSaveStatus("saving")
    try {
      const filePath = currentFile.path
      await apiFetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(filePath)}`,
        {
          method: "PUT",
          body: JSON.stringify({ content: currentFile.content }),
        },
      )
      clearDirty(sessionId, filePath)
      setSaveStatus("saved")
      setTimeout(() => setSaveStatus("idle"), 2000)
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
      <div className="flex border-b border-[hsl(var(--border))] bg-black/20 px-3">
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
              className={`group relative mt-2 flex items-center gap-2 rounded-t-sm border px-3 py-2 pr-8 text-sm cursor-pointer transition-colors ${
                isActive
                  ? "border-[hsl(var(--border))] border-b-[hsl(var(--background))] bg-[hsl(var(--background))] text-[hsl(var(--foreground))]"
                  : "border-transparent text-[hsl(var(--muted-foreground))] hover:border-[hsl(var(--border))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              <span className="truncate">{fileName}</span>
              {file.isDirty && <span className="text-emerald-400">●</span>}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  closeFile(sessionId, file.path)
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[hsl(var(--muted-foreground))] opacity-0 transition-opacity hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] group-hover:opacity-100"
                title="关闭文件"
              >
                <X size={14} />
              </button>
            </div>
          )
        })}
      </div>

      {/* Editor toolbar */}
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] bg-black/20 px-4 py-2">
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
            className="flex items-center gap-1 rounded-md bg-[hsl(var(--studio-primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--studio-primary-fg))] transition-colors hover:bg-[hsl(265_70%_50%)] disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Save size={14} />
            {saveStatus === "saving" ? "保存中..." : "保存"}
          </button>
        </div>
      </div>

      {/* Editor content */}
      <textarea
        value={currentFile.content}
        onChange={(e) => updateContent(sessionId, currentFile.path, e.target.value)}
        disabled={currentFile.isLoading}
        className="min-h-0 flex-1 resize-none border-0 bg-[hsl(var(--background))] p-4 font-mono text-sm text-[hsl(var(--foreground))] placeholder-[hsl(var(--muted-foreground))] focus:outline-none focus:ring-2 focus:ring-[hsl(var(--studio-primary))] disabled:opacity-50"
        placeholder="等待内容加载..."
      />
    </div>
  )
}
