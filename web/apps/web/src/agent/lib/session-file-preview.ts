import { apiFetchResponse, getAuthedUrl } from "../api/client"
import type { PreviewTarget } from "../stores/ui-store"
import { getSessionWorkspaceRoot } from "./session-workspace-root"

const CONTAINER_AGENT_HOME = "/root"

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "bmp"])
const DOCX_EXTS = new Set(["docx", "doc"])
const EXCEL_EXTS = new Set(["xlsx", "xls", "xlsm", "xlsb"])
const PPT_EXTS = new Set(["pptx", "ppt"])
const CSV_EXTS = new Set(["csv"])
const SQLITE_EXTS = new Set(["db", "sqlite", "sqlite3", "db3"])
const MARKDOWN_EXTS = new Set(["md", "markdown"])
const HTML_EXTS = new Set(["html", "htm"])

const OFFICE_PDF_EXTS = new Set(["vsdx", "vsd", "odt", "ods", "odp", "odg", "rtf", "wps", "wpd"])

const USER_READABLE_EXTS = new Set([
  "md",
  "markdown",
  "txt",
  "pdf",
  "doc",
  "docx",
  "rtf",
  "odt",
  "wps",
  "csv",
  "xls",
  "xlsx",
  "xlsm",
  "xlsb",
  "ods",
  "ppt",
  "pptx",
  "pptm",
  "odp",
  "html",
  "htm",
  "vsd",
  "vsdx",
  "odg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "svg",
  "ico",
  "mp4",
  "mov",
  "webm",
  "mp3",
  "wav",
  "m4a",
  "ogg",
])

function getExt(fileName: string): string {
  return fileName.split(".").pop()?.toLowerCase() ?? ""
}

function getDisplayFileName(filePath: string, fileName?: string): string {
  return fileName?.trim() || filePath.split("/").pop() || filePath
}

function expandHomeAlias(filePath: string): string {
  if (filePath === "~" || filePath === "$HOME" || filePath === "${HOME}") {
    return CONTAINER_AGENT_HOME
  }
  for (const alias of ["~/", "$HOME/", "${HOME}/"]) {
    if (filePath.startsWith(alias)) {
      return `${CONTAINER_AGENT_HOME}/${filePath.slice(alias.length)}`
    }
  }
  return filePath
}

function normalizeFilePath(path: string): string {
  const absolute = path.startsWith("/")
  const parts: string[] = []
  for (const part of path.split("/")) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (parts.length && parts[parts.length - 1] !== "..") parts.pop()
      else if (!absolute) parts.push(part)
    } else parts.push(part)
  }
  return `${absolute ? "/" : ""}${parts.join("/")}`
}

export function toSessionRelativeFilePath(sessionId: string, filePath: string): string {
  let trimmed = normalizeFilePath(expandHomeAlias(filePath.trim()))
  const workspaceRoot = getSessionWorkspaceRoot(sessionId)
  if (workspaceRoot) {
    const root = normalizeFilePath(expandHomeAlias(workspaceRoot.trim())).replace(/\/+$/, "")
    if (root.startsWith("/") && !trimmed.startsWith("/")) {
      trimmed = normalizeFilePath(`${root}/${trimmed}`)
    }
    if (root && trimmed.startsWith(`${root}/`)) {
      return trimmed.slice(root.length + 1)
    }
    if (root.startsWith("/")) return trimmed
  }
  if (!trimmed.startsWith("/")) return trimmed
  if (!sessionId) return trimmed
  const marker = `/${sessionId}/`
  const index = trimmed.indexOf(marker)
  return index >= 0 ? trimmed.slice(index + marker.length) : trimmed
}

export function isUserReadableFile(filePath: string): boolean {
  return USER_READABLE_EXTS.has(getExt(filePath.split("/").pop() ?? filePath))
}

export function getSessionFilePath(sessionId: string, filePath: string): string {
  const relPath = toSessionRelativeFilePath(sessionId, filePath)
  return `/api/sessions/${sessionId}/files/${encodeURIComponent(relPath)}`
}

function getSessionPreviewPdfPath(sessionId: string, filePath: string): string {
  const relPath = toSessionRelativeFilePath(sessionId, filePath)
  return `/api/sessions/${sessionId}/preview-pdf/${encodeURIComponent(relPath)}`
}

export function getSessionSqlitePath(sessionId: string, filePath: string): string {
  const relPath = toSessionRelativeFilePath(sessionId, filePath)
  return `/api/sessions/${sessionId}/sqlite/${encodeURIComponent(relPath)}`
}

export function isSqlitePreviewable(fileName: string): boolean {
  return SQLITE_EXTS.has(getExt(fileName))
}

function getSessionFileDownloadUrl(sessionId: string, filePath: string): string {
  return getAuthedUrl(getSessionFilePath(sessionId, filePath))
}

/**
 * 后端把可解码为 UTF-8 的文件返回为 text/plain，二进制文件返回各自的 MIME。
 * 只有文本类内容才能安全地整体读进内存渲染——其余一律不能读 body。
 */
function isTextualContentType(contentType: string): boolean {
  return (
    contentType.startsWith("text/") ||
    contentType.includes("json") ||
    contentType.includes("xml") ||
    contentType.includes("yaml") ||
    contentType.includes("javascript")
  )
}

export function buildBinaryPreviewTarget(
  fileUrl: string,
  downloadUrl: string,
  filePath: string,
  fileName?: string,
): PreviewTarget | null {
  const resolvedFileName = getDisplayFileName(filePath, fileName)
  const ext = getExt(resolvedFileName)

  if (IMAGE_EXTS.has(ext)) {
    return { type: "image", content: downloadUrl, title: resolvedFileName, key: filePath }
  }

  if (ext === "pdf") {
    return { type: "pdf", content: downloadUrl, title: resolvedFileName, key: filePath }
  }

  if (DOCX_EXTS.has(ext)) {
    return { type: "docx", content: downloadUrl, title: resolvedFileName, key: filePath }
  }

  if (EXCEL_EXTS.has(ext)) {
    return { type: "excel", content: downloadUrl, title: resolvedFileName, key: filePath }
  }

  if (PPT_EXTS.has(ext)) {
    return {
      type: "ppt",
      content: fileUrl,
      sourceUrl: downloadUrl,
      title: resolvedFileName,
      key: filePath,
    }
  }

  return null
}

export function buildSessionBinaryPreviewTarget(
  sessionId: string,
  filePath: string,
  fileName?: string,
): PreviewTarget | null {
  const relPath = toSessionRelativeFilePath(sessionId, filePath)
  const fileUrl = getSessionFilePath(sessionId, relPath)
  const downloadUrl = getSessionFileDownloadUrl(sessionId, relPath)
  const common = buildBinaryPreviewTarget(fileUrl, downloadUrl, relPath, fileName)
  if (common) return common

  const resolvedFileName = getDisplayFileName(relPath, fileName)
  const ext = getExt(resolvedFileName)

  if (SQLITE_EXTS.has(ext)) {
    return {
      type: "sqlite",
      content: getSessionSqlitePath(sessionId, relPath),
      sourceUrl: downloadUrl,
      title: resolvedFileName,
      key: relPath,
    }
  }

  if (OFFICE_PDF_EXTS.has(ext)) {
    const pdfUrl = getAuthedUrl(getSessionPreviewPdfPath(sessionId, relPath))
    return { type: "pdf", content: pdfUrl, title: resolvedFileName, key: relPath }
  }

  return null
}

export function isOfficePdfPreviewable(fileName: string): boolean {
  return OFFICE_PDF_EXTS.has(getExt(fileName))
}

export function resolveTextPreviewType(fileName: string): PreviewTarget["type"] {
  const ext = getExt(fileName)
  if (MARKDOWN_EXTS.has(ext)) return "markdown"
  if (CSV_EXTS.has(ext)) return "csv"
  if (HTML_EXTS.has(ext)) return "html"
  return "file"
}

export async function resolveSessionFilePreviewTarget(
  sessionId: string,
  filePath: string,
  fileName?: string,
): Promise<PreviewTarget> {
  const relPath = toSessionRelativeFilePath(sessionId, filePath)
  const resolvedFileName = getDisplayFileName(relPath, fileName)
  const binaryTarget = buildSessionBinaryPreviewTarget(sessionId, relPath, resolvedFileName)
  if (binaryTarget) {
    return binaryTarget
  }

  const downloadUrl = getSessionFileDownloadUrl(sessionId, relPath)

  const res = await apiFetchResponse(getSessionFilePath(sessionId, relPath))
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase()

  if (contentType.startsWith("video/")) {
    void res.body?.cancel()
    return { type: "video", content: downloadUrl, title: resolvedFileName, key: relPath }
  }

  if (contentType.startsWith("audio/")) {
    void res.body?.cancel()
    return { type: "audio", content: downloadUrl, title: resolvedFileName, key: relPath }
  }

  if (!isTextualContentType(contentType)) {
    void res.body?.cancel()
    return { type: "download", content: downloadUrl, title: resolvedFileName, key: relPath }
  }

  const content = await res.text()

  const type = resolveTextPreviewType(resolvedFileName)
  return {
    type,
    content,
    title: resolvedFileName,
    key: relPath,
    servePath: type === "html" ? relPath : undefined,
  }
}
