import {
  Archive,
  Download,
  File,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Film,
  Image,
  Loader2,
  Music,
} from "lucide-react"
import { type ComponentPropsWithRef, useState } from "react"
import type { ExtraProps } from "streamdown"
import { getClient } from "../../api/client"
import { resolveSessionFilePreviewTarget } from "../../lib/session-file-preview"
import { cn } from "../../lib/utils"
import { useUiStore } from "../../stores/ui-store"
import { useCardContext } from "../card/CardContext"

export type FileCardProps = ComponentPropsWithRef<"span"> &
  ExtraProps & {
    "data-rel-path"?: string
    "data-name"?: string
    dataRelPath?: string
    dataName?: string
    sessionId?: string
  }

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "bmp"])
const SHEET_EXTS = new Set(["xlsx", "xls", "xlsm", "xlsb", "csv"])
const TEXT_EXTS = new Set(["txt", "md", "markdown", "pdf", "doc", "docx", "rtf"])
const CODE_EXTS = new Set(["js", "jsx", "ts", "tsx", "py", "go", "json", "yaml", "yml", "html", "css"])
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "mkv", "avi"])
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "m4a", "flac"])
const ARCHIVE_EXTS = new Set(["zip", "tar", "gz", "tgz", "rar", "7z"])

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function decodeAttribute(value: string | undefined): string {
  if (!value) return ""
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function isSafeRelPath(p: string): boolean {
  if (!p || p.startsWith("/")) return false
  const segments = p.split("/")
  return segments.every((s) => s !== ".." && s !== ".")
}

function basename(path: string): string {
  return path.split("/").filter(Boolean).pop() || path
}

function getExt(name: string): string {
  return name.split(".").pop()?.toLowerCase() ?? ""
}

function getFileIcon(name: string) {
  const ext = getExt(name)
  if (IMAGE_EXTS.has(ext)) return Image
  if (SHEET_EXTS.has(ext)) return FileSpreadsheet
  if (TEXT_EXTS.has(ext)) return FileText
  if (CODE_EXTS.has(ext)) return FileCode2
  if (VIDEO_EXTS.has(ext)) return Film
  if (AUDIO_EXTS.has(ext)) return Music
  if (ARCHIVE_EXTS.has(ext)) return Archive
  return File
}

function extractChildrenText(children: unknown): string {
  if (typeof children === "string") return children
  if (Array.isArray(children)) return children.map(extractChildrenText).join("")
  if (children && typeof children === "object" && "props" in children) {
    return extractChildrenText((children as { props?: { children?: unknown } }).props?.children)
  }
  return ""
}

export function FileCardComponent({
  node,
  "data-rel-path": dataRelPathAttribute,
  "data-name": dataNameAttribute,
  dataRelPath,
  dataName,
  sessionId: providedSessionId,
  children,
  className,
  ...props
}: FileCardProps) {
  const nodeProperties =
    node && typeof node === "object" && "properties" in node
      ? (node.properties as Record<string, unknown>)
      : undefined
  const childrenText = extractChildrenText(children)
  const relPath = decodeAttribute(
    dataRelPathAttribute ??
      dataRelPath ??
      stringValue(nodeProperties?.["data-rel-path"]) ??
      stringValue(nodeProperties?.dataRelPath),
  ) || decodeAttribute(childrenText || undefined)
  const name =
    decodeAttribute(
      dataNameAttribute ??
        dataName ??
        stringValue(nodeProperties?.["data-name"]) ??
        stringValue(nodeProperties?.dataName),
    ) || basename(relPath)
  const { sessionId: contextSessionId } = useCardContext()
  const sessionId = providedSessionId ?? contextSessionId
  const [opening, setOpening] = useState(false)
  const Icon = getFileIcon(name)
  const disabled = !sessionId || !relPath || !isSafeRelPath(relPath)

  const handleOpen = async () => {
    if (disabled || opening) return
    setOpening(true)
    try {
      const target = await resolveSessionFilePreviewTarget(sessionId, relPath, name)
      const uiStore = useUiStore.getState()
      uiStore.pushArtifact(target)
      uiStore.setActiveRightTab("preview")
    } finally {
      setOpening(false)
    }
  }

  const handleDownload = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (disabled) return
    void getClient().sessions.downloadFile(sessionId, relPath, name)
  }

  return (
    <span
      {...props}
      className={cn("not-prose my-2 flex max-w-full items-stretch", className)}
    >
      <button
        type="button"
        onClick={handleOpen}
        disabled={disabled || opening}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-l-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2.5 text-left text-[hsl(var(--card-foreground))] shadow-sm transition-colors hover:border-[hsl(var(--primary))]/45 hover:bg-[hsl(var(--accent))]/45 focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
        aria-label={`打开文件：${name}`}
      >
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-[hsl(var(--muted))] text-[hsl(var(--primary))]">
          {opening ? <Loader2 size={18} className="animate-spin" /> : <Icon size={18} />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium leading-5">{name}</span>
          <span className="block truncate text-xs leading-4 text-[hsl(var(--muted-foreground))]">
            点击预览文件
          </span>
        </span>
      </button>
      <button
        type="button"
        onClick={handleDownload}
        disabled={disabled}
        className="flex w-11 shrink-0 items-center justify-center rounded-r-lg border border-l-0 border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
        aria-label={`下载文件：${name}`}
        title="下载"
      >
        <Download size={16} />
      </button>
    </span>
  )
}
