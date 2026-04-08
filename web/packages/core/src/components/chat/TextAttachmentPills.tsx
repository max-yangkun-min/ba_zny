import { Archive, File, FileCode2, FileText, Film, Music, FileSpreadsheet, Image } from "lucide-react"
import type { ParsedTextAttachment } from "../../lib/chat"

function getFileIcon(fileName: string) {
  const lower = fileName.toLowerCase()
  if (/\.(zip|rar|7z|tar|gz)$/.test(lower)) return Archive
  if (/\.(ts|tsx|js|jsx|py|go|rs|java|html|json|yaml|yml|css)$/.test(lower)) return FileCode2
  if (/\.(mp3|wav|flac|m4a|aac|ogg)$/.test(lower)) return Music
  if (/\.(mp4|mov|mkv|avi|webm)$/.test(lower)) return Film
  if (/\.(png|jpg|jpeg|gif|svg|webp|bmp)$/.test(lower)) return Image
  if (/\.(xlsx?|csv)$/.test(lower)) return FileSpreadsheet
  if (/\.(txt|pdf|docx?|rtf|md)$/.test(lower)) return FileText
  return File
}

interface TextAttachmentPillsProps {
  attachments: ParsedTextAttachment[]
}

export function TextAttachmentPills({ attachments }: TextAttachmentPillsProps) {
  if (attachments.length === 0) return null

  return (
    <div className="flex flex-wrap gap-1.5">
      {attachments.map((att) => {
        const Icon = getFileIcon(att.name)
        return (
          <div
            key={att.name}
            className="flex shrink-0 items-center gap-1.5 rounded-full border border-emerald-500/20 bg-emerald-950/40 px-2.5 py-1 text-[11px] text-emerald-200/80"
            title={att.name}
          >
            <Icon size={12} className="shrink-0 text-emerald-400/60" />
            <span className="max-w-40 truncate">{att.name}</span>
          </div>
        )
      })}
    </div>
  )
}
