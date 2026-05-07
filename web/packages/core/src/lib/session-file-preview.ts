import { apiFetchText, getAuthedUrl } from "../api/client"
import type { PreviewTarget } from "../stores/ui-store"

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "bmp"])
const DOCX_EXTS = new Set(["docx", "doc"])
const EXCEL_EXTS = new Set(["xlsx", "xls", "xlsm", "xlsb"])
const PPT_EXTS = new Set(["pptx", "ppt"])
const CSV_EXTS = new Set(["csv"])
const MARKDOWN_EXTS = new Set(["md", "markdown"])
const HTML_EXTS = new Set(["html", "htm"])

function getExt(fileName: string): string {
  return fileName.split(".").pop()?.toLowerCase() ?? ""
}

function getDisplayFileName(filePath: string, fileName?: string): string {
  return fileName?.trim() || filePath.split("/").pop() || filePath
}

function getSessionFilePath(sessionId: string, filePath: string): string {
  return `/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`
}

function getSessionFileDownloadUrl(sessionId: string, filePath: string): string {
  return getAuthedUrl(getSessionFilePath(sessionId, filePath))
}

export function buildSessionBinaryPreviewTarget(
  sessionId: string,
  filePath: string,
  fileName?: string,
): PreviewTarget | null {
  const resolvedFileName = getDisplayFileName(filePath, fileName)
  const ext = getExt(resolvedFileName)
  const filePathUrl = getSessionFilePath(sessionId, filePath)
  const downloadUrl = getSessionFileDownloadUrl(sessionId, filePath)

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
      content: filePathUrl,
      sourceUrl: downloadUrl,
      title: resolvedFileName,
      key: filePath,
    }
  }

  return null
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

  const content = await apiFetchText(`/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`)
  const ext = getExt(resolvedFileName)
  const type: PreviewTarget["type"] = MARKDOWN_EXTS.has(ext)
    ? "markdown"
    : CSV_EXTS.has(ext)
      ? "csv"
    : HTML_EXTS.has(ext)
      ? "html"
      : "file"

  return {
    type,
    content,
    title: resolvedFileName,
    key: filePath,
  }
}
