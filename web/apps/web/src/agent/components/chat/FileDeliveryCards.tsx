import { Download, Film, Loader2 } from "lucide-react"
import { useMemo, useState } from "react"
import { resolveSessionFilePreviewTarget } from "../../lib/session-file-preview"
import { useBladeClient } from "../../provider"
import type { ToolCallInfo } from "../../schemas/message"
import { useUiStore } from "../../stores/ui-store"
import { extractToolFilePath, formatToolName } from "./display-utils"

const AGENT_WORKSPACE_DIR_NAME = "智能助手工作空间"

/** 语言/类型展示名：取扩展名的大写形式即可读（PY → Python 这类映射只做常见项）。 */
const EXT_LABELS: Record<string, string> = {
  py: "Python",
  js: "JavaScript",
  ts: "TypeScript",
  tsx: "TypeScript",
  jsx: "JavaScript",
  md: "Markdown",
  html: "HTML",
  css: "CSS",
  json: "JSON",
  csv: "CSV",
  xlsx: "Excel",
  docx: "Word",
  pptx: "PPT",
  pdf: "PDF",
  sh: "Shell",
  sql: "SQL",
}

function toWorkspaceRelPath(rawPath: string, sessionId: string): string | null {
  const sessionRoot = `/root/${AGENT_WORKSPACE_DIR_NAME}/${sessionId}`
  let relPath: string
  if (rawPath.startsWith(`${sessionRoot}/`)) {
    relPath = rawPath.slice(sessionRoot.length + 1)
  } else if (!rawPath.startsWith("/")) {
    relPath = rawPath.replace(/^\.\//, "")
  } else {
    return null
  }
  if (!relPath || relPath.startsWith("../") || relPath.includes("/../")) return null
  // 隐藏目录（.agent 等内部文件）不作为交付物展示。
  if (relPath.split("/").some((segment) => segment.startsWith("."))) return null
  return relPath
}

function basename(path: string): string {
  return path.split("/").filter(Boolean).pop() || path
}

function getExtLabel(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? ""
  if (!ext || ext === name.toLowerCase()) return "文件"
  return EXT_LABELS[ext] ?? ext.toUpperCase()
}

const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "mkv", "avi"])

function isVideoFile(name: string): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? ""
  return VIDEO_EXTS.has(ext)
}

/** 从该轮工具调用中提取智能体写入的工作区文件（去重、按出现顺序）。 */
export function collectDeliveredFiles(
  toolCalls: ToolCallInfo[],
  sessionId: string,
): Array<{ relPath: string; name: string }> {
  const seen = new Set<string>()
  const files: Array<{ relPath: string; name: string }> = []
  for (const toolCall of toolCalls) {
    if (toolCall.status !== "done") continue
    const toolName = formatToolName(toolCall.name)
    if (toolName !== "Write" && toolName !== "Edit") continue
    const rawPath = extractToolFilePath(toolCall)
    if (!rawPath) continue
    const relPath = toWorkspaceRelPath(rawPath, sessionId)
    if (!relPath || seen.has(relPath)) continue
    seen.add(relPath)
    files.push({ relPath, name: basename(relPath) })
  }
  return files
}

export function DeliveryCard({
  path,
  name,
  sessionId,
  description,
  displayName,
  compact = false,
  onOpen,
  onDownloadStarted,
  onDownloadSucceeded,
}: {
  /** 文件路径：工作目录下的相对路径，或容器内的绝对路径。 */
  path: string
  name: string
  sessionId: string
  /** 副标题；不传时按扩展名显示「Markdown · AI 生成」这类默认说明。 */
  description?: string
  /** 卡片可读名称；下载文件名仍使用 name。 */
  displayName?: string
  /** 会话总结使用正文 MEDIA 卡片的紧凑样式。 */
  compact?: boolean
  onOpen?: () => void
  onDownloadStarted?: () => void
  onDownloadSucceeded?: () => void
}) {
  const client = useBladeClient()
  const [opening, setOpening] = useState(false)
  const [downloading, setDownloading] = useState(false)

  const handleOpen = async () => {
    if (opening) return
    setOpening(true)
    try {
      const target = await resolveSessionFilePreviewTarget(sessionId, path, name)
      const uiStore = useUiStore.getState()
      // 需求 10.2：点击卡片 → 打开文件区并定位到该文件。pushArtifact 默认就会展开
      // 面板并切到预览页签，不用再额外单独调 setRightPanelCollapsed/setActiveRightTab。
      uiStore.pushArtifact(target, "user")
      onOpen?.()
      // 移动端（≤767px）：点击文件卡即打开全屏预览。用 matchMedia 同步判断，
      // 避免把 app 专属 hook 引入 vendored 的 src/agent 代码。断点与 use-is-mobile 保持一致。
      if (typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches) {
        uiStore.setMobilePreviewOpen(true)
      }
    } finally {
      setOpening(false)
    }
  }

  const handleDownload = async () => {
    if (downloading) return
    setDownloading(true)
    onDownloadStarted?.()
    try {
      await client.sessions.downloadFile(sessionId, path, name)
      onDownloadSucceeded?.()
    } catch {
      // 下载失败不能误报成功，也不能影响其他交互。
    } finally {
      setDownloading(false)
    }
  }

  return (
    <div
      data-artifact-kind={isVideoFile(name) ? "video" : "file"}
      className={compact
        ? "file-delivery-card group/delivery relative flex w-full max-w-full items-stretch self-start overflow-hidden rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-sm transition-colors hover:bg-[hsl(var(--accent)/0.45)] focus-within:ring-1 focus-within:ring-[hsl(var(--ring))]"
        : "file-delivery-card group/delivery relative flex w-[320px] max-w-full items-center self-start rounded-[14px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] transition-colors duration-150 hover:border-[hsl(var(--primary)/0.3)] hover:bg-[hsl(var(--muted)/0.6)] focus-within:ring-1 focus-within:ring-[hsl(var(--ring))]"
      }
    >
      <button
        type="button"
        onClick={() => void handleOpen()}
        disabled={opening}
        className={compact
          ? "flex min-w-0 flex-1 items-center gap-1.5 bg-transparent py-1.5 pl-2 pr-8 text-left text-[hsl(var(--card-foreground))] focus:outline-none disabled:cursor-wait"
          : "flex min-w-0 flex-1 items-center gap-3 rounded-[14px] px-[15px] py-[13px] text-left focus:outline-none disabled:cursor-wait"
        }
        aria-label={`打开文件：${displayName || name}`}
        title={displayName ? `${displayName}\n${name}` : name}
      >
        <span className={compact
          ? "flex h-5 w-5 shrink-0 items-center justify-center text-[hsl(var(--primary))]"
          : "flex h-[42px] w-[42px] shrink-0 items-center justify-center rounded-[11px] bg-gradient-to-br from-[hsl(var(--primary))/0.1] to-[hsl(var(--primary))/0.2] text-[hsl(var(--primary))]"
        }>
          {opening ? (
            <Loader2 size={compact ? 15 : 22} className="animate-spin" aria-hidden="true" />
          ) : isVideoFile(name) ? (
            <Film size={compact ? 15 : 22} aria-hidden="true" />
          ) : (
            <FileGlyph />
          )}
        </span>
        <span className={compact ? "min-w-0" : "flex min-w-0 flex-1 flex-col gap-0.5"}>
          <span className={compact ? "block truncate text-xs font-medium leading-5" : "truncate text-[15px] font-semibold text-[hsl(var(--foreground))]"}>{displayName || name}</span>
          {!compact ? (
          <span className="flex items-center gap-1.5 truncate text-[12.5px] text-[hsl(var(--muted-foreground))]">
            {description ? (
              <span className="truncate">{description}</span>
            ) : (
              <>
                <span className="font-mono">{getExtLabel(name)}</span>
                <span aria-hidden="true">·</span>
                <span className="text-[hsl(var(--primary))]">AI 生成</span>
              </>
            )}
          </span>
          ) : null}
        </span>
      </button>
      <button
        type="button"
        disabled={downloading}
        onClick={(event) => {
          event.stopPropagation()
          void handleDownload()
        }}
        className={compact
          ? "absolute inset-y-0 right-0 flex w-7 items-center justify-center bg-transparent text-[hsl(var(--muted-foreground))] opacity-0 transition-[opacity,color] hover:text-[hsl(var(--foreground))] focus:opacity-100 focus:outline-none group-hover/delivery:opacity-100 group-focus-within/delivery:opacity-100"
          : "absolute right-3 top-1/2 grid h-8 w-8 -translate-y-1/2 place-items-center rounded-lg text-[hsl(var(--muted-foreground))] opacity-0 transition-opacity hover:bg-[hsl(var(--background))] hover:text-[hsl(var(--foreground))] focus:opacity-100 focus:outline-none group-hover/delivery:opacity-100"
        }
        title="下载文件"
        aria-label={`下载文件：${displayName || name}`}
      >
        {downloading ? (
          <Loader2 size={compact ? 13 : 16} className="animate-spin" aria-hidden="true" />
        ) : (
          <Download size={compact ? 13 : 16} aria-hidden="true" />
        )}
      </button>
    </div>
  )
}

function FileGlyph() {
  return (
    <svg
      width="21"
      height="21"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="m10 13-2 2 2 2" />
      <path d="m14 17 2-2-2-2" />
    </svg>
  )
}

/** 文件交付卡片组（需求 10）：助手在本轮写入的工作区文件，以卡片形式内联展示。 */
export function FileDeliveryCards({
  toolCalls,
  sessionId,
}: {
  toolCalls: ToolCallInfo[]
  sessionId: string
}) {
  const files = useMemo(() => collectDeliveredFiles(toolCalls, sessionId), [toolCalls, sessionId])
  if (files.length === 0) return null

  return (
    <div className="flex flex-col gap-2">
      {files.map((file) => (
        <DeliveryCard key={file.relPath} path={file.relPath} name={file.name} sessionId={sessionId} />
      ))}
    </div>
  )
}
