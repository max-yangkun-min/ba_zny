import { Download, FileVideo } from "lucide-react"
import { useState } from "react"

interface Props {
  src: string
  title?: string
}

// 视频用原生 <video> 播放：浏览器按 HTTP Range 流式拉取，不会把整文件读进内存。
// 这正是修复 30MB 视频卡死页面的关键——之前视频会被当成文本整体下载并塞进代码编辑器。
export function VideoPreview({ src, title }: Props) {
  const [error, setError] = useState(false)

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-sm text-[hsl(var(--muted-foreground))]">
        <FileVideo size={28} />
        <p>当前视频格式无法在浏览器中播放。</p>
        <a
          href={src}
          download={title}
          className="inline-flex items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-3 py-1.5 text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
        >
          <Download size={14} />
          下载视频
        </a>
      </div>
    )
  }

  return (
    <div className="flex h-full items-center justify-center bg-black p-2">
      {/* biome-ignore lint/a11y/useMediaCaption: 用户生成的视频无字幕轨道 */}
      <video
        src={src}
        controls
        preload="metadata"
        className="max-h-full max-w-full"
        onError={() => setError(true)}
      >
        您的浏览器不支持视频播放。
      </video>
    </div>
  )
}
