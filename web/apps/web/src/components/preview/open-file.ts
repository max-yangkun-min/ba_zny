import type { PreviewTarget } from "@agent/core"
import { apiFetchText, getAuthedUrl } from "@agent/core"

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "bmp"])
const DOCX_EXTS = new Set(["docx", "doc"])
const EXCEL_EXTS = new Set(["xlsx", "xls", "xlsm", "xlsb"])
const CSV_EXTS = new Set(["csv"])
const MARKDOWN_EXTS = new Set(["md", "markdown"])
const HTML_EXTS = new Set(["html", "htm"])

type PushArtifact = (target: PreviewTarget) => void

export async function openFileInPreview(
  sessionId: string,
  filePath: string,
  fileName: string,
  pushArtifact: PushArtifact,
  shouldOpen: () => boolean = () => true,
): Promise<void> {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? ""
  const fileUrl = getAuthedUrl(`/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`)

  if (IMAGE_EXTS.has(ext)) {
    if (!shouldOpen()) return
    pushArtifact({ type: "image", content: fileUrl, title: fileName, key: filePath })
    return
  }

  if (ext === "pdf") {
    if (!shouldOpen()) return
    pushArtifact({ type: "pdf", content: fileUrl, title: fileName, key: filePath })
    return
  }

  if (DOCX_EXTS.has(ext)) {
    if (!shouldOpen()) return
    pushArtifact({ type: "docx", content: fileUrl, title: fileName, key: filePath })
    return
  }

  if (EXCEL_EXTS.has(ext)) {
    if (!shouldOpen()) return
    pushArtifact({ type: "excel", content: fileUrl, title: fileName, key: filePath })
    return
  }

  try {
    const content = await apiFetchText(
      `/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`,
    )
    const type: PreviewTarget["type"] = MARKDOWN_EXTS.has(ext)
      ? "markdown"
      : CSV_EXTS.has(ext)
        ? "csv"
      : HTML_EXTS.has(ext)
        ? "html"
        : "file"

    if (!shouldOpen()) {
      return
    }

    pushArtifact({ type, content, title: fileName, key: filePath })
  } catch {
    /* file may not exist */
  }
}
