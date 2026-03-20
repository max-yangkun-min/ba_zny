import { apiFetchText, getBaseUrl, useSessionStore, useUiStore } from "@agent/core"
import { FileCode2, FileImage, FileText } from "lucide-react"
import type { PhaseInfo } from "../store"

const IMG_EXTS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "bmp"])

function getFileIcon(fileName: string) {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? ""
  if (IMG_EXTS.has(ext)) return <FileImage size={14} />
  if (["ts", "tsx", "js", "jsx", "py", "go", "rs", "java", "c", "cpp", "h"].includes(ext))
    return <FileCode2 size={14} />
  return <FileText size={14} />
}

interface Props {
  phase: PhaseInfo
}

export function PhaseFileList({ phase }: Props) {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const pushArtifact = useUiStore((s) => s.pushArtifact)

  const handleFileClick = async (file: { path: string; fileName: string }) => {
    if (!sessionId) return
    const ext = file.fileName.split(".").pop()?.toLowerCase() ?? ""
    const fileUrl = `${getBaseUrl()}/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`

    if (IMG_EXTS.has(ext)) {
      pushArtifact({ type: "image", content: fileUrl, title: file.fileName, key: file.path })
      return
    }
    if (ext === "pdf") {
      pushArtifact({ type: "pdf", content: fileUrl, title: file.fileName, key: file.path })
      return
    }

    try {
      const content = await apiFetchText(
        `/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`,
      )
      const mdExts = ["md", "markdown"]
      const htmlExts = ["html", "htm"]
      let type: "file" | "markdown" | "html" = "file"
      if (mdExts.includes(ext)) type = "markdown"
      else if (htmlExts.includes(ext)) type = "html"
      pushArtifact({ type, content, title: file.fileName, key: file.path })
    } catch {
      /* file may not exist */
    }
  }

  if (phase.files.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-8 text-[hsl(var(--muted-foreground))]">
        <FileText size={24} className="mb-2 opacity-40" />
        <span className="text-xs">该阶段暂无文件产出</span>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-1">
      {phase.files.map((file) => (
        <button
          key={file.path}
          type="button"
          onClick={() => void handleFileClick(file)}
          className="flex items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-[hsl(var(--accent))]"
        >
          <span className="text-[hsl(var(--primary))]">{getFileIcon(file.fileName)}</span>
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-[hsl(var(--foreground))]">
            {file.fileName}
          </span>
          <span className="shrink-0 text-[10px] text-[hsl(var(--muted-foreground))]">
            {file.path.split("/").slice(0, -1).join("/")}
          </span>
        </button>
      ))}
    </div>
  )
}
