import type { BladeClient } from "@blade-hq/agent-client"
import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type ImgHTMLAttributes } from "react"
import { useOptionalBladeClient } from "../context"

export interface MessageImageProps extends ImgHTMLAttributes<HTMLImageElement> {
  client?: BladeClient | null
  /** Load the original only when explicitly requested, such as a lightbox. */
  original?: boolean
}

const assetPattern = /^\/api\/(sessions|share)\/([^/]+)\/media\/([a-f0-9]{64})$/

/** Shared image transport for live messages, history, tool results and lightboxes. */
export const MessageImage = forwardRef<HTMLImageElement, MessageImageProps>(function MessageImage(
  { client: suppliedClient, src, original = false, alt, style, ...props }, ref,
) {
  const contextClient = useOptionalBladeClient()
  const client = suppliedClient ?? contextClient
  const element = useRef<HTMLImageElement>(null)
  useImperativeHandle(ref, () => element.current as HTMLImageElement)
  const [visible, setVisible] = useState(false)
  const [result, setResult] = useState<{ source: string; client: BladeClient; url: string | null } | null>(null)
  const match = src?.match(assetPattern)
  const scope = match?.[1]
  const sessionId = match?.[2]
  const assetId = match?.[3]
  const identity = assetId && client ? client.buildAuthedUrl(src!) : ""
  const source = `${src}:${original}:${identity}`

  useEffect(() => {
    const node = element.current
    if (!node || !assetId) return
    if (original || typeof IntersectionObserver === "undefined") {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true)
        observer.disconnect()
      }
    }, { rootMargin: "200px" })
    observer.observe(node)
    return () => observer.disconnect()
  }, [assetId, original])

  useEffect(() => {
    if (!visible || !client || !sessionId || !assetId) return
    let alive = true
    let objectUrl: string | null = null
    const pending = scope === "share"
      ? client.sessions.fetchSharedImage(sessionId, assetId, !original)
      : client.sessions.fetchImage(sessionId, assetId, !original)
    void pending.then((blob) => {
      if (!alive) return
      objectUrl = URL.createObjectURL(blob)
      setResult({ source, client, url: objectUrl })
    }).catch(() => {
      if (alive) setResult({ source, client, url: null })
    })
    return () => {
      alive = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [visible, client, scope, sessionId, assetId, original, source])

  const current = result?.source === source && result.client === client ? result : null
  const imageStyle = { aspectRatio: props.width && props.height ? `${props.width}/${props.height}` : undefined, ...style }
  return <img
    {...props}
    ref={element}
    src={assetId ? current?.url ?? undefined : src}
    alt={assetId && current?.url === null ? "图片加载失败" : alt}
    loading={original ? "eager" : "lazy"}
    style={assetId && !current?.url && !props.height ? { minHeight: 64, ...imageStyle } : imageStyle}
  />
})
