import { Download, ExternalLink } from "lucide-react"

interface Props {
  url: string
  title?: string
}

export function PdfPreview({ url, title }: Props) {
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1 border-b px-2 py-1">
        <div className="flex-1" />
        <a
          href={url}
          download={title}
          className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
        >
          <Download size={12} />
          下载
        </a>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
        >
          <ExternalLink size={12} />
          新窗口
        </a>
      </div>
      <div className="min-h-0 flex-1">
        <iframe
          src={url}
          title="PDF 预览"
          className="h-full w-full border-0"
        />
      </div>
    </div>
  )
}
