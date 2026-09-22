import { apiFetchResponse, getAuthedUrl } from "../api/client"
import type { PreviewTarget } from "../stores/ui-store"
import { getSessionWorkspaceRoot } from "./session-workspace-root"

/** 沙盒里的用户家目录，与后端 `CONTAINER_AGENT_HOME` 一致。 */
const CONTAINER_AGENT_HOME = "/root"

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "bmp"])
const DOCX_EXTS = new Set(["docx", "doc"])
const EXCEL_EXTS = new Set(["xlsx", "xls", "xlsm", "xlsb"])
const PPT_EXTS = new Set(["pptx", "ppt"])
const CSV_EXTS = new Set(["csv"])
// PocketBase 的 pb_data/data.db 也走这条：快速搭建默认用它，业务数据全在里面。
const SQLITE_EXTS = new Set(["db", "sqlite", "sqlite3", "db3"])
const MARKDOWN_EXTS = new Set(["md", "markdown"])
const HTML_EXTS = new Set(["html", "htm"])

/** 需要后端 soffice 转 PDF 才能预览的 Office 格式 */
const OFFICE_PDF_EXTS = new Set(["vsdx", "vsd", "odt", "ods", "odp", "odg", "rtf", "wps", "wpd"])

/** 用户能直接读懂的文件：文档、表格、演示、网页、图片和音视频。 */
const USER_READABLE_EXTS = new Set([
  // 文档
  "md",
  "markdown",
  "txt",
  "pdf",
  "doc",
  "docx",
  "rtf",
  "odt",
  "wps",
  // 表格
  "csv",
  "xls",
  "xlsx",
  "xlsm",
  "xlsb",
  "ods",
  // 演示（pptm 是带宏的 PowerPoint，后端同样按演示文稿预览）
  "ppt",
  "pptx",
  "pptm",
  "odp",
  // 网页与图表
  "html",
  "htm",
  "vsd",
  "vsdx",
  "odg",
  // 图片
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "svg",
  "ico",
  // 音视频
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

/**
 * 提示词写给智能体的工作目录是 `$HOME/智能助手工作空间/<sessionId>` 形态，
 * 智能体常照抄成 `$HOME/...` 或 `~/...` 回传。先展开成真实家目录，否则它们不以
 * `/` 开头，会被当作相对路径原样保留，和同一个文件的其它写法各开一个页签。
 */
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

/**
 * 同一个文件会以多种形态出现：工具参数里的绝对路径
 * （`/root/智能助手工作空间/<sessionId>/output/a.md`）、家目录别名形态
 * （`$HOME/…`、`~/…`），以及后端事件里的工作区相对路径（`output/a.md`）。
 * 文件页签用路径做身份，不归一就会为同一个文件开好几个页签。
 */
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
  // 优先用后端给的真实工作目录做锚点。daemon 会话的目录由用户自己选、项目会话的
  // 目录用业务名称，这两种路径里根本没有 session id，靠猜是对不上的。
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
  // 工作目录还没同步到前端时的退路：默认工作区固定以 session id 结尾。
  const marker = `/${sessionId}/`
  const index = trimmed.indexOf(marker)
  // 工作区外的文件保留绝对路径：它本来就没有相对形态，不存在重复风险。
  return index >= 0 ? trimmed.slice(index + marker.length) : trimmed
}

/**
 * 是否是非技术用户能直接阅读的文件。代码、配置、日志等只在用户主动点开时展示，
 * 智能体写入时不自动新增文件页签。
 */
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

/** 是否是 SQLite 数据库文件。二进制，绝不能按文本打开——那样保存会直接写坏它。 */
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

  // SQLite 是二进制，不能整体读进内存渲染；交给后端只读解析出表和行。
  if (SQLITE_EXTS.has(ext)) {
    return {
      type: "sqlite",
      content: getSessionSqlitePath(sessionId, relPath),
      sourceUrl: downloadUrl,
      title: resolvedFileName,
      key: relPath,
    }
  }

  // 需要后端 soffice 转 PDF 的 Office 格式（Visio 等）
  if (OFFICE_PDF_EXTS.has(ext)) {
    const pdfUrl = getAuthedUrl(getSessionPreviewPdfPath(sessionId, relPath))
    return { type: "pdf", content: pdfUrl, title: resolvedFileName, key: relPath }
  }

  return null
}

/** 判断文件是否需要后端 soffice 转 PDF 才能预览 */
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
  // 归一为工作区相对路径，绝对路径和相对路径指向同一文件时共用一个页签。
  const relPath = toSessionRelativeFilePath(sessionId, filePath)
  const resolvedFileName = getDisplayFileName(relPath, fileName)
  const binaryTarget = buildSessionBinaryPreviewTarget(sessionId, relPath, resolvedFileName)
  if (binaryTarget) {
    return binaryTarget
  }

  const downloadUrl = getSessionFileDownloadUrl(sessionId, relPath)

  // 其余文件按后端返回的 Content-Type 分派，而不是猜扩展名：
  // 视频/音频/压缩包等二进制文件绝不能读 body（整体读进内存会卡死页面），
  // 改为把下载 URL 交给原生 <video>/<audio> 流式播放，或回退为下载。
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
