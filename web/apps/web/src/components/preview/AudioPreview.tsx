import { Download, FileAudio } from "lucide-react"
import { useState } from "react"

interface Props {
  src: string
  title?: string
}

// 音频同样用原生 <audio> 流式播放，避免整文件读进内存。
export function AudioPreview({ src, title }: Props) {
  const [error, setError] = useState(false)

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-sm text-[hsl(var(--muted-foreground))]">
        <FileAudio size={28} />
        <p>当前音频格式无法在浏览器中播放。</p>
        <a
          href={src}
          download={title}
          className="inline-flex items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-3 py-1.5 text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
        >
          <Download size={14} />
          下载音频
        </a>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 px-6">
      <FileAudio size={36} className="text-[hsl(var(--muted-foreground))]" />
      {title ? (
        <p className="break-all text-center text-xs text-[hsl(var(--foreground))]">{title}</p>
      ) : null}
      {/* biome-ignore lint/a11y/useMediaCaption: 用户生成的音频无字幕轨道 */}
      <audio src={src} controls preload="metadata" className="w-full max-w-md" onError={() => setError(true)}>
        您的浏览器不支持音频播放。
      </audio>
    </div>
  )
}
