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
    <div className={cn("grid gap-2", className)}>
      {files.map((file) => {
        const Icon = getFileIcon(file.name)
        return (
          <div
            key={`${file.name}-${file.data.slice(0, 32)}`}
            className="flex items-center gap-3 rounded-xl border border-[hsl(var(--border))] bg-black/20 px-3 py-2.5"
            title={file.name}
          >
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white/5 text-[hsl(var(--muted-foreground))]">
              <Icon size={16} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                {file.name}
              </div>
              <div className="text-[11px] uppercase tracking-[0.16em] text-[hsl(var(--muted-foreground))]">
                {getFileExtension(file.name)}
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
}
