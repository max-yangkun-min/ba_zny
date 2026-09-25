import { Archive, File, FileCode2, FileText, Film, Music, FileSpreadsheet, Image } from "lucide-react"
import type { ParsedTextAttachment } from "@blade-hq/agent-client/internal"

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
  /**
   * R6：点击 pill 时的预览回调。不传时保持纯展示（向后兼容）。
   */
  onPreview?: (attachment: ParsedTextAttachment) => void
}

export function TextAttachmentPills({ attachments, onPreview }: TextAttachmentPillsProps) {
  if (attachments.length === 0) return null

  const pillClass =
    "flex shrink-0 items-center gap-1.5 rounded-full border border-[hsl(var(--primary)/0.2)] bg-[hsl(var(--primary)/0.08)] px-2.5 py-1 text-[11px] text-[hsl(var(--primary)/0.8)]"

  return (
    <div className="flex flex-wrap gap-1.5">
      {attachments.map((att, index) => {
        const Icon = getFileIcon(att.name)
        const key = `${att.uploadedPath ?? att.name}:${att.name}:${index}`
        const content = (
          <>
            <Icon size={12} className="shrink-0 text-[hsl(var(--primary)/0.6)]" />
            <span className="max-w-40 truncate">{att.name}</span>
          </>
        )
        if (onPreview) {
          return (
            <button
              key={key}
              type="button"
              onClick={() => onPreview(att)}
              className={`${pillClass} cursor-pointer transition-colors hover:border-[hsl(var(--primary)/0.45)]`}
              title={`预览 ${att.name}`}
            >
              {content}
            </button>
          )
        }
        return (
          <div key={key} className={pillClass} title={att.name}>
            {content}
          </div>
        )
      })}
    </div>
  )
}
