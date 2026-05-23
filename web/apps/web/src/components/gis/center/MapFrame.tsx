import { type GisMapCommand, useGisStore } from "@blade-hq/agent-kit/react"
import { MapPinned } from "lucide-react"
import { useEffect, useRef, useState } from "react"

const EMPTY_COMMANDS: GisMapCommand[] = []

export function MapFrame({
  sessionId,
  mapUrl,
}: {
  sessionId: string
  mapUrl: string
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const [frameLoadVersion, setFrameLoadVersion] = useState(0)
  const pendingCommands = useGisStore((state) =>
    state.pendingMapCommandsBySession[sessionId] ?? EMPTY_COMMANDS,
  )
  const consumeMapCommand = useGisStore((state) => state.consumeMapCommand)
  const normalizedMapUrl = mapUrl.trim()

  useEffect(() => {
    if (!normalizedMapUrl) {
      return
    }

    const listener = (_event: MessageEvent) => {
      // TODO: 后续支持地图 iframe 反向回传 host 事件。
    }

    window.addEventListener("message", listener)
    return () => {
      window.removeEventListener("message", listener)
    }
  }, [normalizedMapUrl])

  useEffect(() => {
    void frameLoadVersion

    if (!normalizedMapUrl || pendingCommands.length === 0) {
      return
    }

    const targetWindow = iframeRef.current?.contentWindow
    if (!targetWindow) {
      return
    }

    for (const command of pendingCommands) {
      targetWindow.postMessage(
        {
          __bladeBridge: true,
          direction: "host-to-agent",
          action: command.action,
          payload: command.payload,
          meta: {
            sessionId,
            timestamp: command.createdAt,
            ...(command.toolCallId ? { toolCallId: command.toolCallId } : {}),
          },
        },
        "*",
      )
      consumeMapCommand(sessionId, command.id)
    }
  }, [consumeMapCommand, frameLoadVersion, normalizedMapUrl, pendingCommands, sessionId])

  if (!normalizedMapUrl) {
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-4 py-3">
          <MapPinned size={16} className="text-[hsl(var(--muted-foreground))]" />
          <h2 className="text-sm font-semibold text-[hsl(var(--foreground))]">地图</h2>
        </div>
        <div className="flex min-h-0 flex-1 items-center justify-center px-6">
          <div className="max-w-sm rounded-2xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card))] px-8 py-10 text-center">
            <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">
              <MapPinned size={24} />
            </div>
            <p className="text-sm font-medium text-[hsl(var(--foreground))]">未配置 GIS 地图 URL</p>
            <p className="mt-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
              请在服务端配置 <code>BLADE_GIS_MAP_URL</code> 后刷新页面。
            </p>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-4 py-3">
        <MapPinned size={16} className="text-[hsl(var(--muted-foreground))]" />
        <h2 className="text-sm font-semibold text-[hsl(var(--foreground))]">地图</h2>
      </div>
      <iframe
        key={normalizedMapUrl}
        ref={iframeRef}
        title="GIS 地图"
        src={normalizedMapUrl}
        className="min-h-0 flex-1 border-0 bg-[hsl(var(--background))]"
        onLoad={() => setFrameLoadVersion((version) => version + 1)}
      />
    </div>
  )
}
