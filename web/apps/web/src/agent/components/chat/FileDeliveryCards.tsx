import { Download, Loader2 } from "lucide-react"
import { useMemo, useState } from "react"
import { getAuthedUrl } from "../../api/client"
import { getSessionFilePath, resolveSessionFilePreviewTarget } from "../../lib/session-file-preview"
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
}: {
  /** 文件路径：工作目录下的相对路径，或容器内的绝对路径。 */
  path: string
  name: string
  sessionId: string
  /** 副标题；不传时按扩展名显示「Markdown · AI 生成」这类默认说明。 */
  description?: string
}) {
  const [opening, setOpening] = useState(false)

  const handleOpen = async () => {
    if (opening) return
    setOpening(true)
    try {
      const target = await resolveSessionFilePreviewTarget(sessionId, path, name)
      const uiStore = useUiStore.getState()
      // 需求 10.2：点击卡片 → 打开文件区并定位到该文件。
      uiStore.setRightPanelCollapsed(false)
      uiStore.setActiveRightTab("preview")
      uiStore.pushArtifact(target)
      // 移动端（≤767px）：点击文件卡即打开全屏预览。用 matchMedia 同步判断，
      // 避免把 app 专属 hook 引入 vendored 的 src/agent 代码。断点与 use-is-mobile 保持一致。
      if (typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches) {
        uiStore.setMobilePreviewOpen(true)
      }
    } finally {
      setOpening(false)
    }
  }

  const downloadUrl = useMemo(
    () => getAuthedUrl(getSessionFilePath(sessionId, path)),
    [sessionId, path],
  )

  return (
    <div className="file-delivery-card group/delivery relative flex w-[320px] max-w-full items-center self-start rounded-[14px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] transition-colors duration-150 hover:border-[hsl(var(--primary)/0.3)] hover:bg-[hsl(var(--muted)/0.6)] focus-within:ring-1 focus-within:ring-[hsl(var(--ring))]">
      <button
        type="button"
        onClick={() => void handleOpen()}
        disabled={opening}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-[14px] px-[15px] py-[13px] text-left focus:outline-none disabled:cursor-wait"
        aria-label={`打开文件：${name}`}
      >
        <span className="flex h-[42px] w-[42px] shrink-0 items-center justify-center rounded-[11px] bg-gradient-to-br from-[hsl(var(--primary))/0.1] to-[hsl(var(--primary))/0.2] text-[hsl(var(--primary))]">
          {opening ? (
            <Loader2 size={22} className="animate-spin" aria-hidden="true" />
          ) : (
            <FileGlyph />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-[15px] font-semibold text-[hsl(var(--foreground))]">{name}</span>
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
        </span>
      </button>
      <a
        href={downloadUrl}
        download={name}
        onClick={(event) => event.stopPropagation()}
        className="absolute right-3 top-1/2 grid h-8 w-8 -translate-y-1/2 place-items-center rounded-lg text-[hsl(var(--muted-foreground))] opacity-0 transition-opacity hover:bg-[hsl(var(--background))] hover:text-[hsl(var(--foreground))] focus:opacity-100 focus:outline-none group-hover/delivery:opacity-100"
        title="下载文件"
        aria-label={`下载文件：${name}`}
      >
        <Download size={16} aria-hidden="true" />
      </a>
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
