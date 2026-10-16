/**
 * 协同空间大屏里的文件预览。
 *
 * **复用 chat 那套 previewer**（PDF / Excel / Word / PPT / CSV / SQLite / 视频 /
 * 音频 / 图片 / HTML / Markdown），不另写一套——它们已经处理了各自格式的一堆边角。
 *
 * 唯一不能复用的是 `PreviewContent` 里 `file` / `markdown` 走的 `TextArtifactView`：
 * 它绑着 `activeSessionId`，编辑后会往**会话**的文件接口存盘。协同文件不属于任何
 * 会话，走它会把内容写到错误的地方。所以文本类在这里直接用 `MarkdownPreview` /
 * `FilePreview`（两者都只吃内容，不碰会话），其余全部交给 `PreviewContent`。
 */
import { apiFetchText, getAuthedUrl } from "@/agent"
import type { PreviewTarget } from "@/agent"
import { FilePreview } from "@/components/preview/FilePreview"
import { MarkdownPreview } from "@/components/preview/MarkdownPreview"
import { IframePreview } from "@/components/preview/IframePreview"
import { PreviewContent } from "@/components/preview/PreviewPanel"
import { roomFileUrl } from "@/lib/chat-rooms-api"
import { Loader2 } from "lucide-react"
import { useEffect, useState } from "react"

const TEXT_KINDS = new Set(["markdown", "csv", "text", "html"])

type PreviewKind = PreviewTarget["type"] | "text"

const EXTENSION_KINDS: Array<[RegExp, PreviewKind]> = [
  [/\.(png|jpe?g|gif|webp|bmp|avif|ico)$/i, "image"],
  [/\.svg$/i, "image"],
  [/\.pdf$/i, "pdf"],
  [/\.(xlsx?|xlsm)$/i, "excel"],
  [/\.docx?$/i, "docx"],
  [/\.pptx?$/i, "ppt"],
  [/\.csv$/i, "csv"],
  [/\.(mp4|webm|mov|m4v)$/i, "video"],
  [/\.(mp3|wav|ogg|m4a|flac)$/i, "audio"],
  [/\.(sqlite3?|db)$/i, "sqlite"],
  [/\.(md|markdown)$/i, "markdown"],
  [/\.html?$/i, "html"],
  [
    /\.(txt|log|json|ya?ml|toml|ini|conf|py|ts|tsx|js|jsx|go|rs|java|c|cc|cpp|h|sh|sql|css|xml)$/i,
    "text",
  ],
]

export function previewKindOf(fileName: string): PreviewKind {
  for (const [pattern, kind] of EXTENSION_KINDS) {
    if (pattern.test(fileName)) return kind
  }
  return "download"
}

export function RoomFilePreview({
  roomId,
  fileName,
}: {
  roomId: string
  fileName: string
}) {
  const kind = previewKindOf(fileName)
  const url = getAuthedUrl(roomFileUrl(roomId, fileName))
  const [text, setText] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!TEXT_KINDS.has(kind)) return
    let cancelled = false
    setText(null)
    setFailed(false)
    apiFetchText(url)
      .then((content) => {
        if (!cancelled) setText(content)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [kind, url])

  if (TEXT_KINDS.has(kind)) {
    if (failed) {
      return <PreviewMessage>这个文件读不出来，可能已经被删掉了。</PreviewMessage>
    }
    if (text === null) {
      return (
        <PreviewMessage>
          <Loader2 size={14} className="animate-spin" />
          加载中
        </PreviewMessage>
      )
    }
    if (kind === "markdown") return <MarkdownPreview content={text} />
    if (kind === "html") {
      return (
        <div className="h-full">
          <IframePreview html={text} />
        </div>
      )
    }
    if (kind === "csv") {
      return (
        <PreviewContent
          target={{ type: "csv", content: text, title: fileName }}
          onTextStateChange={noop}
        />
      )
    }
    return <FilePreview content={text} title={fileName} />
  }

  const target: PreviewTarget = {
    type: kind as Exclude<PreviewKind, "text">,
    content: url,
    title: fileName,
    key: fileName,
  }
  return <PreviewContent target={target} onTextStateChange={noop} />
}

function noop() {}

function PreviewMessage({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
      {children}
    </div>
  )
}
