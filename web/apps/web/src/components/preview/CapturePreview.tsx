import { getCaptureFrame } from "@/agent"
import { Monitor } from "lucide-react"
import { useEffect, useMemo, useState } from "react"

type Props = {
  streamId: string
  revision?: number
}

export function CapturePreview({ streamId, revision }: Props) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision 是新帧到达的触发源，getCaptureFrame 读取可变缓存，body 内无需引用
  const frame = useMemo(() => getCaptureFrame(streamId), [streamId, revision])

  useEffect(() => {
    if (!frame?.data_base64 || !frame.mime) return
    const binary = atob(frame.data_base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    const url = URL.createObjectURL(new Blob([bytes], { type: frame.mime }))
    setObjectUrl((previous) => {
      if (previous) URL.revokeObjectURL(previous)
      return url
    })
    return () => URL.revokeObjectURL(url)
  }, [frame?.data_base64, frame?.mime])

  if (!objectUrl) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
        <Monitor className="h-8 w-8" />
        <p>等待运行窗口画面...</p>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#111]">
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-white/10 px-3 text-xs text-zinc-300">
        <span className="truncate">运行窗口捕获</span>
        <span className="shrink-0 font-mono">#{frame?.seq ?? 0}</span>
      </div>
      <div className="grid min-h-0 flex-1 place-items-center overflow-auto p-2">
        <img
          src={objectUrl}
          alt="运行窗口捕获"
          className="max-h-full max-w-full object-contain"
        />
      </div>
    </div>
  )
}
