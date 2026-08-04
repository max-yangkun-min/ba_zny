import { apiFetchResponse, getAuthedUrl } from "../api/client"
import type { PreviewTarget } from "../stores/ui-store"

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

function getExt(fileName: string): string {
  return fileName.split(".").pop()?.toLowerCase() ?? ""
}

function getDisplayFileName(filePath: string, fileName?: string): string {
  return fileName?.trim() || filePath.split("/").pop() || filePath
}

export function getSessionFilePath(sessionId: string, filePath: string): string {
  return `/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`
}

function getSessionPreviewPdfPath(sessionId: string, filePath: string): string {
  return `/api/sessions/${sessionId}/preview-pdf/${encodeURIComponent(filePath)}`
}

export function getSessionSqlitePath(sessionId: string, filePath: string): string {
  return `/api/sessions/${sessionId}/sqlite/${encodeURIComponent(filePath)}`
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
  const fileUrl = getSessionFilePath(sessionId, filePath)
  const downloadUrl = getSessionFileDownloadUrl(sessionId, filePath)
  const common = buildBinaryPreviewTarget(fileUrl, downloadUrl, filePath, fileName)
  if (common) return common

  const resolvedFileName = getDisplayFileName(filePath, fileName)
  const ext = getExt(resolvedFileName)

  // SQLite 是二进制，不能整体读进内存渲染；交给后端只读解析出表和行。
  if (SQLITE_EXTS.has(ext)) {
    return {
      type: "sqlite",
      content: getSessionSqlitePath(sessionId, filePath),
      sourceUrl: downloadUrl,
      title: resolvedFileName,
      key: filePath,
    }
  }

  // 需要后端 soffice 转 PDF 的 Office 格式（Visio 等）
  if (OFFICE_PDF_EXTS.has(ext)) {
    const pdfUrl = getAuthedUrl(getSessionPreviewPdfPath(sessionId, filePath))
    return { type: "pdf", content: pdfUrl, title: resolvedFileName, key: filePath }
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
  const resolvedFileName = getDisplayFileName(filePath, fileName)
  const binaryTarget = buildSessionBinaryPreviewTarget(sessionId, filePath, resolvedFileName)
  if (binaryTarget) {
    return binaryTarget
  }

  const downloadUrl = getSessionFileDownloadUrl(sessionId, filePath)

  // 其余文件按后端返回的 Content-Type 分派，而不是猜扩展名：
  // 视频/音频/压缩包等二进制文件绝不能读 body（整体读进内存会卡死页面），
  // 改为把下载 URL 交给原生 <video>/<audio> 流式播放，或回退为下载。
  const res = await apiFetchResponse(getSessionFilePath(sessionId, filePath))
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase()

  if (contentType.startsWith("video/")) {
    void res.body?.cancel()
    return { type: "video", content: downloadUrl, title: resolvedFileName, key: filePath }
  }

  if (contentType.startsWith("audio/")) {
    void res.body?.cancel()
    return { type: "audio", content: downloadUrl, title: resolvedFileName, key: filePath }
  }

  if (!isTextualContentType(contentType)) {
    void res.body?.cancel()
    return { type: "download", content: downloadUrl, title: resolvedFileName, key: filePath }
  }

  const content = await res.text()

  const type = resolveTextPreviewType(resolvedFileName)
  return {
    type,
    content,
    title: resolvedFileName,
    key: filePath,
    servePath: type === "html" ? filePath : undefined,
  }
}
