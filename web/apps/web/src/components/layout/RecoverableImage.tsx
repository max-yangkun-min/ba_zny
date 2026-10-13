import { PUBLIC_ASSET_RECOVERY_INTERVAL } from "@/lib/public-assets"
import { type ImgHTMLAttributes, useEffect, useRef, useState } from "react"

interface RecoverableImageProps
  extends Omit<ImgHTMLAttributes<HTMLImageElement>, "src" | "alt"> {
  src: string
  fallbackSrc: string
  alt: string
  retryInterval?: number
}

/** 加载配置图片失败时显示内置图片，并定时重试配置地址。 */
export function RecoverableImage({
  src,
  fallbackSrc,
  alt,
  retryInterval = PUBLIC_ASSET_RECOVERY_INTERVAL,
  onError,
  ...props
}: RecoverableImageProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const retryTimerRef = useRef<{ source: string; id: number } | null>(null)
  const displayedSrc = failedSrc === src ? fallbackSrc : src

  useEffect(() => {
    return () => {
      if (retryTimerRef.current?.source === src) {
        window.clearTimeout(retryTimerRef.current.id)
        retryTimerRef.current = null
      }
    }
  }, [src])

  return (
    <img
      {...props}
      src={displayedSrc}
      alt={alt}
      onError={(event) => {
        onError?.(event)
        if (displayedSrc !== src) return

        setFailedSrc(src)
        if (retryTimerRef.current?.source === src) return
        const id = window.setTimeout(() => {
          if (retryTimerRef.current?.id === id) retryTimerRef.current = null
          setFailedSrc((current) => (current === src ? null : current))
        }, retryInterval)
        retryTimerRef.current = { source: src, id }
      }}
    />
  )
}
