import { Loader2 } from "lucide-react"
import { useState } from "react"

interface Props {
  url?: string
  html?: string
}

export function IframePreview({ url, html }: Props) {
  if (html) {
    return (
      <IframeContent
        key={`html:${html}`}
        label="页面加载中..."
        title="HTML 预览"
        sandbox="allow-scripts"
        srcDoc={html}
      />
    )
  }

  return (
    <IframeContent
      key={`url:${url ?? ""}`}
      label="网页加载中..."
      title="URL 预览"
      sandbox="allow-scripts allow-same-origin"
      src={url}
    />
  )
}

interface IframeContentProps {
  label: string
  sandbox: string
  src?: string
  srcDoc?: string
  title: string
}

function IframeContent({ label, sandbox, src, srcDoc, title }: IframeContentProps) {
  const [loading, setLoading] = useState(true)

  return (
    <div className="relative h-full w-full">
      {loading && <LoadingOverlay label={label} />}
      <iframe
        src={src}
        srcDoc={srcDoc}
        title={title}
        className={`h-full w-full border-0 transition-opacity ${loading ? "opacity-0" : "opacity-100"}`}
        sandbox={sandbox}
        onLoad={() => setLoading(false)}
      />
    </div>
  )
}

function LoadingOverlay({ label }: { label: string }) {
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center bg-[hsl(var(--background))]">
      <div className="flex items-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
        <Loader2 size={18} className="animate-spin" />
        <span>{label}</span>
      </div>
    </div>
  )
}
