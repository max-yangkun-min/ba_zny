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
import { useBladeClient } from "../context"
import { cn } from "../lib/utils"
import { isSafeMediaPath } from "../lib/media-tags"

export type FileCardProps = ComponentPropsWithRef<"span"> &
  ExtraProps & {
    "data-path"?: string
    "data-name"?: string
    dataPath?: string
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

function getFileIcon(name: string) {
  const ext = name.split(".").pop()?.toLowerCase() ?? ""
  if (IMAGE_EXTS.has(ext)) return Image
  if (SHEET_EXTS.has(ext)) return FileSpreadsheet
  if (TEXT_EXTS.has(ext)) return FileText
  if (CODE_EXTS.has(ext)) return FileCode2
  if (VIDEO_EXTS.has(ext)) return Film
  if (AUDIO_EXTS.has(ext)) return Music
  if (ARCHIVE_EXTS.has(ext)) return Archive
  return File
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function extractChildrenText(children: unknown): string {
  if (typeof children === "string") return children
  if (Array.isArray(children)) return children.map(extractChildrenText).join("")
  if (children && typeof children === "object" && "props" in children) {
    return extractChildrenText((children as { props?: { children?: unknown } }).props?.children)
  }
  return ""
}

/**
 * 智能体产出文件的下载卡片（由 MEDIA 行折叠而来）。
 *
 * 整张卡片只有一个动作：下载。第一方界面点卡片是「在右侧预览」，那依赖 app 的 artifact
 * 面板，SDK 里没有这块，所以不摆预览入口也不写预览文案——UI 不能承诺不存在的能力。
 */
export function FileCard({
  node,
  "data-path": pathAttribute,
  "data-name": nameAttribute,
  dataPath,
  dataName,
  sessionId,
  children,
  className,
  ...props
}: FileCardProps) {
  const client = useBladeClient()
  const [downloading, setDownloading] = useState(false)
  const [failed, setFailed] = useState(false)

  // sanitize 之后属性可能以 kebab-case prop、camelCase prop 或 HAST node 属性抵达，
  // 三种都读一遍；全都没有时退回标签内容（折叠时写的就是文件名）。
  const nodeProperties =
    node && typeof node === "object" && "properties" in node
      ? (node.properties as Record<string, unknown>)
      : undefined
  const path =
    pathAttribute ??
    dataPath ??
    stringValue(nodeProperties?.["data-path"]) ??
    stringValue(nodeProperties?.dataPath) ??
    ""
  const name =
    nameAttribute ??
    dataName ??
    stringValue(nodeProperties?.["data-name"]) ??
    stringValue(nodeProperties?.dataName) ??
    extractChildrenText(children) ??
    ""

  const disabled = !sessionId || !isSafeMediaPath(path)
  const Icon = getFileIcon(name)

  const handleDownload = async () => {
    if (disabled || downloading || !sessionId) return
    setDownloading(true)
    setFailed(false)
    try {
      await client.sessions.downloadFile(sessionId, path, name)
    } catch {
      setFailed(true)
    } finally {
      setDownloading(false)
    }
  }

  return (
    <span {...props} className={cn("blade-chat-file-card", className)}>
      <button
        type="button"
        onClick={handleDownload}
        disabled={disabled || downloading}
        aria-label={`下载文件：${name}`}
        title={failed ? "下载失败，点击重试" : `下载 ${name}`}
      >
        <span className="blade-chat-file-card-icon">
          {downloading ? <Loader2 size={15} className="animate-spin" /> : <Icon size={15} />}
        </span>
        <span className="blade-chat-file-card-name">{name}</span>
        <Download size={13} className="blade-chat-file-card-action" />
      </button>
      {failed && <span className="blade-chat-file-card-error">下载失败</span>}
    </span>
  )
}
