import { uploadFiles, useAuthStore, useSession } from "@agent/core"
import { FolderTree, Loader2, Upload } from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { type ChangeEvent, useRef, useState } from "react"
import { SessionDetail, SessionDetailTrigger } from "../session/SessionDetail"
import { SessionDropdown } from "../session/SessionDropdown"
import { FileTree } from "../workspace/FileTree"

export function LeftPanel() {
  const { activeSession } = useSession()
  const logout = useAuthStore((s) => s.logout)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set())
  const [isUploading, setIsUploading] = useState(false)
  const queryClient = useQueryClient()
  const fileInputRef = useRef<HTMLInputElement>(null)

  const uploadTargetDir = () => {
    // Filter to visible dirs: all ancestor paths must also be expanded
    const candidates = Array.from(expandedDirs)
      .filter((path) => path !== ".")
      .filter((path) => {
        const parts = path.split("/").filter(Boolean)
        for (let i = 1; i < parts.length; i++) {
          const ancestor = parts.slice(0, i).join("/")
          if (!expandedDirs.has(ancestor)) return false
        }
        return true
      })
    if (candidates.length === 0) return "."

    return candidates.reduce((deepestPath, currentPath) => {
      const deepestDepth = deepestPath.split("/").filter(Boolean).length
      const currentDepth = currentPath.split("/").filter(Boolean).length
      return currentDepth > deepestDepth ? currentPath : deepestPath
    }, candidates[0] ?? ".")
  }

  const handleUploadChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files
    if (!activeSession || !files || files.length === 0) {
      event.target.value = ""
      return
    }

    setIsUploading(true)
    try {
      const result = await uploadFiles(activeSession.id, uploadTargetDir(), files)
      queryClient.invalidateQueries({ queryKey: ["file-tree", activeSession.id] })
      if (result.failed.length > 0) {
        alert(`部分文件上传失败: ${result.failed.join(", ")}`)
      }
    } catch (error) {
      console.error("Upload files failed", error)
      alert("上传文件失败")
    } finally {
      setIsUploading(false)
      event.target.value = ""
    }
  }

  const handleUploadClick = () => {
    fileInputRef.current?.click()
  }

  return (
    <div className="flex h-full flex-col bg-[hsl(var(--card))]">
      <div className="border-b px-3 py-3">
        <div className="mb-2 text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
          会话
        </div>
        <SessionDropdown />
      </div>
      <div className="flex min-h-0 flex-1 flex-col px-3 py-3">
        <div className="mb-2 flex shrink-0 items-center justify-between gap-2 text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
          <div className="flex items-center gap-2">
            <FolderTree size={12} />
            工作区
          </div>
          <button
            type="button"
            disabled={!activeSession || isUploading}
            onClick={handleUploadClick}
            className="rounded p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted-foreground))/10] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isUploading ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <FileTree
            key={activeSession?.id}
            sessionId={activeSession?.id ?? null}
            onExpandedDirsChange={setExpandedDirs}
          />
        </div>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={handleUploadChange}
        />
      </div>
      {historyOpen && activeSession && (
        <div className="border-t px-3 py-3">
          <SessionDetail session={activeSession} />
        </div>
      )}
      <div className="border-t px-3 py-3">
        <div className="flex items-center justify-between">
          {activeSession ? (
            <SessionDetailTrigger onClick={() => setHistoryOpen((v) => !v)} />
          ) : (
            <span />
          )}
          <button
            type="button"
            onClick={logout}
            className="text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
          >
            退出
          </button>
        </div>
      </div>
    </div>
  )
}
