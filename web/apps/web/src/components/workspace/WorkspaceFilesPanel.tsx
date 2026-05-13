import { uploadFiles } from "@agent/core"
import { useQueryClient } from "@tanstack/react-query"
import { FolderTree, FolderUp, Loader2, Upload } from "lucide-react"
import { type ChangeEvent, useRef, useState } from "react"
import { cn } from "@/lib/utils"
import { FileTree } from "./FileTree"
import { PhaseProgressPanel } from "./PhaseProgressPanel"

interface WorkspaceFilesPanelProps {
  sessionId: string | null
  enableEditor?: boolean
  className?: string
  treeContainerClassName?: string
  title?: string
}

export function WorkspaceFilesPanel({
  sessionId,
  enableEditor = false,
  className,
  treeContainerClassName,
  title = "工作区",
}: WorkspaceFilesPanelProps) {
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set())
  const [isUploading, setIsUploading] = useState(false)
  const queryClient = useQueryClient()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)

  const uploadTargetDir = () => {
    const candidates = Array.from(expandedDirs)
      .filter((path) => path !== ".")
      .filter((path) => {
        const parts = path.split("/").filter(Boolean)
        for (let index = 1; index < parts.length; index += 1) {
          const ancestor = parts.slice(0, index).join("/")
          if (!expandedDirs.has(ancestor)) return false
        }
        return true
      })

    if (candidates.length === 0) {
      return "."
    }

    return candidates.reduce((deepestPath, currentPath) => {
      const deepestDepth = deepestPath.split("/").filter(Boolean).length
      const currentDepth = currentPath.split("/").filter(Boolean).length
      return currentDepth > deepestDepth ? currentPath : deepestPath
    }, candidates[0] ?? ".")
  }

  const handleUploadChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files
    if (!sessionId || !files || files.length === 0) {
      event.target.value = ""
      return
    }

    setIsUploading(true)
    try {
      const targetDir = uploadTargetDir()
      const result = await uploadFiles(sessionId, targetDir, files)
      await queryClient.invalidateQueries({
        queryKey: ["file-tree", sessionId],
        refetchType: "all",
      })
      await queryClient.refetchQueries({
        queryKey: ["file-tree", sessionId],
        type: "active",
      })

      if (targetDir !== ".") {
        setExpandedDirs((prev) => {
          const next = new Set(prev)
          next.add(targetDir)
          return next
        })
      }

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

  const handleFolderUploadClick = () => {
    folderInputRef.current?.click()
  }

  return (
    <div className={cn("flex flex-col", className)}>
      <PhaseProgressPanel sessionId={sessionId} className="mb-3" />
      <div className="mb-2 flex shrink-0 items-center justify-between gap-2 text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
        <div className="flex items-center gap-2">
          <FolderTree size={12} />
          {title}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={!sessionId || isUploading}
            onClick={handleUploadClick}
            className="rounded p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted-foreground))/10] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
            title="上传文件"
          >
            {isUploading ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
          </button>
          <button
            type="button"
            disabled={!sessionId || isUploading}
            onClick={handleFolderUploadClick}
            className="rounded p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted-foreground))/10] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
            title="上传文件夹"
          >
            {isUploading ? <Loader2 size={12} className="animate-spin" /> : <FolderUp size={12} />}
          </button>
        </div>
      </div>
      <div className={treeContainerClassName}>
        <FileTree
          key={sessionId ?? "workspace-empty"}
          sessionId={sessionId}
          enableEditor={enableEditor}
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
      <input
        ref={folderInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleUploadChange}
        // biome-ignore lint/suspicious/noExplicitAny: webkitdirectory is a non-standard HTML attribute
        {...({ webkitdirectory: "" } as any)}
      />
    </div>
  )
}
