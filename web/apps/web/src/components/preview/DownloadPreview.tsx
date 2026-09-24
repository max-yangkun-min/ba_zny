import { Download, ExternalLink } from "lucide-react"

interface Props {
  url: string
  title?: string
}

function formatFileName(url: string, title?: string) {
  if (title?.trim()) {
    return title.trim()
  }

  const lastSlashIndex = url.lastIndexOf("/")
  if (lastSlashIndex >= 0) {
    const segment = url.slice(lastSlashIndex + 1)
    const [pathName] = segment.split("?")
    if (pathName) {
      return pathName
    }
  }

  return "文件"
}

export function DownloadPreview({ url, title }: Props) {
  const fileName = formatFileName(url, title)

  return (
    <div className="flex h-full flex-col">
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-sm text-muted-foreground">
        <div className="w-full max-w-xl rounded-xl border border-border bg-background p-6 text-center">
          <p className="mb-3 leading-relaxed">
            当前文件为二进制格式，界面无法直接预览。
          </p>
          <p className="mb-5 break-all text-xs text-foreground">{fileName}</p>
          <div className="flex justify-center gap-3">
            <a
              href={url}
              download={fileName}
              className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-1.5 text-xs text-foreground transition-colors hover:bg-accent"
              title="下载文件"
            >
              <Download size={14} />
              下载文件
            </a>
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              title="新标签页打开"
            >
              <ExternalLink size={14} />
              新窗口打开
            </a>
          </div>
        </div>
      </div>
    </div>
  )
}
