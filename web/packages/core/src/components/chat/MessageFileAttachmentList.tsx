import { Archive, File, FileCode2, FileText, Film, Music } from "lucide-react"
import type { FileContentPart } from "../../schemas/message"
import { cn } from "../../lib/utils"

function getFileExtension(fileName: string) {
  const extension = fileName.split(".").pop()
  return extension && extension !== fileName ? extension.toUpperCase() : "FILE"
}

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
}

export function MessageFileAttachmentList({
  files,
  className,
}: MessageFileAttachmentListProps) {
  if (files.length === 0) {
    return null
  }

  return (
    <div className={cn("flex flex-wrap gap-1.5", className)}>
      {files.map((file) => {
        const Icon = getFileIcon(file.name)
        return (
          <div
            key={`${file.name}-${file.data.slice(0, 32)}`}
            className="flex shrink-0 items-center gap-1.5 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-1 text-[11px] text-[hsl(var(--foreground))]"
            title={file.name}
          >
            <Icon size={12} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
            <span className="max-w-32 truncate">{file.name}</span>
          </div>
        )
      })}
    </div>
  )
}
