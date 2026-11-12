import { Download, Film, FolderOutput, Loader2 } from "lucide-react"
import { useMemo, useState } from "react"
import { useBladeHost, useOptionalBladeClient } from "../context"
import type { ToolCallInfo } from "@blade-hq/agent-client/internal"
import { extractToolFilePath, formatToolName } from "./display-utils"

const AGENT_WORKSPACE_DIR_NAME = "智能助手工作空间"

const EXT_LABELS: Record<string, string> = {
  py: "PY",
  js: "JS",
  ts: "TS",
  tsx: "TSX",
  jsx: "JSX",
  md: "MD",
  html: "HTML",
  css: "CSS",
  json: "JSON",
  csv: "CSV",
  xlsx: "XLSX",
  docx: "DOCX",
  pptx: "PPTX",
  pdf: "PDF",
  sh: "SH",
  sql: "SQL",
}

export type DeliveredFileChangeKind = "created" | "modified"

export interface DeliveredFileEntry {
  relPath: string
  name: string
  changeKind: DeliveredFileChangeKind
}

export function normalizeDeliveredRelPath(rawPath: string, sessionId: string): string | null {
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
  if (relPath.split("/").some((segment) => segment.startsWith("."))) return null
  return relPath
}

function basename(path: string): string {
  return path.split("/").filter(Boolean).pop() || path
}

function getExtLabel(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? ""
  if (!ext || ext === name.toLowerCase()) return "FILE"
  return EXT_LABELS[ext] ?? ext.slice(0, 4).toUpperCase()
}

const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "mkv", "avi"])

function isVideoFile(name: string): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? ""
  return VIDEO_EXTS.has(ext)
}

/** 从该轮工具调用中提取智能体写入或修改的工作区文件（去重、按首次出现顺序）。 */
export function collectDeliveredFiles(
  toolCalls: ToolCallInfo[],
  sessionId: string,
  excludePaths?: ReadonlySet<string>,
): DeliveredFileEntry[] {
  const byPath = new Map<string, DeliveredFileEntry>()
  for (const toolCall of toolCalls) {
    if (toolCall.status !== "done") continue
    const toolName = formatToolName(toolCall.name)
    if (toolName !== "Write" && toolName !== "Edit" && toolName !== "MultiEdit") continue
    const rawPath = extractToolFilePath(toolCall)
    if (!rawPath) continue
    const relPath = normalizeDeliveredRelPath(rawPath, sessionId)
    if (!relPath) continue
    if (excludePaths?.has(relPath) || excludePaths?.has(rawPath)) continue
    const changeKind: DeliveredFileChangeKind = toolName === "Write" ? "created" : "modified"
    const existing = byPath.get(relPath)
    if (!existing) {
      byPath.set(relPath, { relPath, name: basename(relPath), changeKind })
    } else if (existing.changeKind === "modified" && changeKind === "created") {
      byPath.set(relPath, { ...existing, changeKind: "created" })
    }
  }
  return [...byPath.values()]
}

export function DeliveryCard({
  path,
  name,
  sessionId,
  description,
  displayName,
  changeKind,
  compact = false,
  onOpen,
  onDownloadStarted,
  onDownloadSucceeded,
}: {
  path: string
  name: string
  sessionId: string
  description?: string
  displayName?: string
  changeKind?: DeliveredFileChangeKind
  compact?: boolean
  onOpen?: () => void
  onDownloadStarted?: () => void
  onDownloadSucceeded?: () => void
}) {
  const client = useOptionalBladeClient()
  const host = useBladeHost()
  const [opening, setOpening] = useState(false)
  const [downloading, setDownloading] = useState(false)

  const handleOpen = async () => {
    if (opening) return
    if (!host.openWorkspaceFile) {
      await handleDownload()
      return
    }
    setOpening(true)
    try {
      await host.openWorkspaceFile({ sessionId, path, name })
      onOpen?.()
    } finally {
      setOpening(false)
    }
  }

  const handleDownload = async () => {
    if (downloading || !client) return
    setDownloading(true)
    onDownloadStarted?.()
    try {
      await client.sessions.downloadFile(sessionId, path, name)
      onDownloadSucceeded?.()
    } catch {
    } finally {
      setDownloading(false)
    }
  }

  const badgeText = changeKind === "modified" ? "已更新" : "新建"

  return (
    <div
      data-artifact-kind={isVideoFile(name) ? "video" : "file"}
      className={compact
        ? "file-delivery-card group/delivery relative flex w-full max-w-full items-stretch self-start overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-sm transition-colors hover:bg-[hsl(var(--accent)/0.45)] focus-within:ring-1 focus-within:ring-[hsl(var(--ring))]"
        : "file-delivery-card group/delivery relative flex w-full max-w-full items-center self-start rounded-[12px] border border-[hsl(var(--border)/0.85)] bg-[hsl(var(--background)/0.65)] transition-colors duration-150 hover:border-[hsl(var(--primary)/0.4)] hover:bg-[hsl(var(--accent)/0.4)] focus-within:ring-1 focus-within:ring-[hsl(var(--ring))]"
      }
    >
      <button
        type="button"
        onClick={() => void handleOpen()}
        disabled={opening}
        className={compact
          ? "flex min-w-0 flex-1 items-center gap-1.5 bg-transparent py-1.5 pl-2.5 pr-8 text-left text-[hsl(var(--card-foreground))] focus:outline-none disabled:cursor-wait"
          : "flex min-w-0 flex-1 items-center gap-3 rounded-[12px] px-3 py-2.5 pr-11 text-left focus:outline-none disabled:cursor-wait"
        }
        aria-label={`打开文件：${displayName || name}`}
        title={displayName ? `${displayName}\n${path}` : path}
      >
        <span className={compact
          ? "flex h-5 w-5 shrink-0 items-center justify-center text-[hsl(var(--primary))]"
          : "flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-[hsl(var(--primary)/0.12)] font-mono text-[11px] font-bold text-[hsl(var(--primary))]"
        }>
          {opening ? (
            <Loader2 size={compact ? 14 : 18} className="animate-spin" aria-hidden="true" />
          ) : isVideoFile(name) ? (
            <Film size={compact ? 14 : 18} aria-hidden="true" />
          ) : compact ? (
            <FileGlyph />
          ) : (
            getExtLabel(name)
          )}
        </span>
        <span className={compact ? "min-w-0" : "flex min-w-0 flex-1 flex-col gap-0.5"}>
          <span className={compact ? "block truncate text-xs font-medium leading-5" : "truncate text-[13px] font-semibold text-[hsl(var(--foreground))]"}>{displayName || name}</span>
          {!compact ? (
            <span className="flex items-center gap-1.5 truncate text-xs text-[hsl(var(--muted-foreground))]">
              {description ? (
                <span className="truncate">{description}</span>
              ) : (
                <>
                  <span className="truncate">{path}</span>
                  <span aria-hidden="true">·</span>
                  <span className="shrink-0 text-[hsl(var(--primary))]">{badgeText}</span>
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
          ? "absolute inset-y-0 right-0 flex w-7 items-center justify-center bg-transparent text-[hsl(var(--muted-foreground))] opacity-0 [@media(hover:none)]:opacity-100 transition-[opacity,color] hover:text-[hsl(var(--foreground))] focus:opacity-100 focus:outline-none group-hover/delivery:opacity-100 group-focus-within/delivery:opacity-100"
          : "absolute right-2.5 top-1/2 grid h-8 w-8 -translate-y-1/2 place-items-center rounded-[8px] text-[hsl(var(--muted-foreground))] opacity-0 [@media(hover:none)]:opacity-100 transition-opacity hover:bg-[hsl(var(--card))] hover:text-[hsl(var(--foreground))] focus:opacity-100 focus:outline-none group-hover/delivery:opacity-100"
        }
        title="下载文件"
        aria-label={`下载文件：${displayName || name}`}
      >
        {downloading ? (
          <Loader2 size={compact ? 13 : 15} className="animate-spin" aria-hidden="true" />
        ) : (
          <Download size={compact ? 13 : 15} aria-hidden="true" />
        )}
      </button>
    </div>
  )
}

function FileGlyph() {
  return (
    <svg
      width="15"
      height="15"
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
    </svg>
  )
}

/** 回合末交付与改动文件卡（参考 DeepSeek ui-deliverables）：汇总展示本轮写入或更新的工作区文件。 */
export function FileDeliveryCards({
  toolCalls,
  sessionId,
  excludePaths,
}: {
  toolCalls: ToolCallInfo[]
  sessionId: string
  excludePaths?: ReadonlySet<string>
}) {
  const files = useMemo(
    () => collectDeliveredFiles(toolCalls, sessionId, excludePaths),
    [toolCalls, sessionId, excludePaths],
  )
  if (files.length === 0) return null

  return (
    <div
      data-testid="turn-deliverables-card"
      className="ml-10 flex flex-col gap-2 rounded-[16px] border border-[hsl(var(--border)/0.85)] bg-[hsl(var(--card))] p-3 shadow-xs"
    >
      <div className="flex items-center justify-between gap-2 px-0.5 text-xs text-[hsl(var(--muted-foreground))]">
        <span className="inline-flex items-center gap-1.5 font-medium text-[hsl(var(--foreground))]">
          <FolderOutput size={13} className="text-[hsl(var(--primary))]" aria-hidden="true" />
          <span>本轮产出与改动文件（{files.length}）</span>
        </span>
        <span className="hidden sm:inline">点击查看预览</span>
      </div>
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        {files.map((file) => (
          <DeliveryCard
            key={file.relPath}
            path={file.relPath}
            name={file.name}
            changeKind={file.changeKind}
            sessionId={sessionId}
          />
        ))}
      </div>
    </div>
  )
}
