import { Archive, File, FileCode2, FileText, Film, Music } from "lucide-react"
import type { FileContentPart } from "@blade-hq/agent-client/internal"
import { cn } from "../lib/utils"

function getFileIcon(fileName: string) {
  const lowerName = fileName.toLowerCase()

  if (/\.(zip|rar|7z|tar|gz|bz2|xz)$/.test(lowerName)) {
    return Archive
  }
  if (/\.(ts|tsx|js|jsx|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|css|scss|html|json|yaml|yml|toml|md)$/.test(lowerName)) {
    return FileCode2
  }
  if (/\.(mp3|wav|flac|m4a|aac|ogg)$/.test(lowerName)) {
    return Music
  }
  if (/\.(mp4|mov|mkv|avi|webm|wmv)$/.test(lowerName)) {
    return Film
  }
  if (/\.(txt|pdf|doc|docx|rtf|odt)$/.test(lowerName)) {
    return FileText
  }
  return File
}

interface MessageFileAttachmentListProps {
  files: FileContentPart[]
  className?: string
  /**
   * R6：点击 pill 时的预览回调。不传时 pill 保持纯展示（向后兼容，Home /
   * ChatDev 等复用点零改动）。调用方自己决定 URL 来源 + 渲染什么（lightbox /
   * FilePreviewDialog / 下载等）。
   */
  onPreview?: (file: FileContentPart) => void
}

export function MessageFileAttachmentList({
  files,
  className,
  onPreview,
}: MessageFileAttachmentListProps) {
  if (files.length === 0) {
    return null
  }

  const pillClass =
    "blade-chat-file-card flex shrink-0 items-center gap-1.5 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-1 text-[11px] text-[hsl(var(--foreground))]"

  return (
    <div className={cn("flex flex-wrap gap-1.5", className)}>
      {files.map((file) => {
        const Icon = getFileIcon(file.name)
        const key = `${file.name}-${file.data.slice(0, 32)}`
        const content = (
          <>
            <Icon size={12} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
            <span className="max-w-32 truncate">{file.name}</span>
          </>
        )
        if (onPreview) {
          return (
            <button
              key={key}
              type="button"
              part="file-card"
              onClick={() => onPreview(file)}
              className={cn(pillClass, "cursor-pointer transition-colors hover:border-[hsl(var(--ring)/0.5)]")}
              title={`预览 ${file.name}`}
            >
              {content}
            </button>
          )
        }
        return (
          <div key={key} part="file-card" className={pillClass} title={file.name}>
            {content}
          </div>
        )
      })}
    </div>
  )
}
