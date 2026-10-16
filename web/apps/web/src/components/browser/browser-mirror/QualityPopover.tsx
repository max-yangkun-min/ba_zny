import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { ChevronDown } from "lucide-react"
import { toolBtn } from "./browser-mirror-styles"
import { QUALITY_OPTS, type Quality } from "./browser-mirror-utils"
import { ConnStats } from "./ConnStats"

export function QualityPopover({
  connected,
  quality,
  onQualityChange,
  levelName,
  latency,
  bw,
  fps,
}: {
  connected: boolean
  quality: Quality
  onQualityChange: (v: Quality) => void
  levelName: string
  latency: number | null
  bw: number
  fps: number
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="连接状态与画质"
          className="browser-mirror-tool-btn"
          style={{ ...toolBtn, display: "inline-flex", alignItems: "center", gap: 4 }}
        >
          {connected ? null : (
            <>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  color: "hsl(var(--swf-danger))",
                }}
              >
                <span style={{ width: 6, height: 6, borderRadius: "50%", background: "currentColor" }} />
                未连接
              </span>
              <span style={{ opacity: 0.5 }}>·</span>
            </>
          )}
          <span>{QUALITY_OPTS.find((o) => o.value === quality)?.label ?? "自适应"}</span>
          <ChevronDown size={12} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            fontSize: 12,
            whiteSpace: "nowrap",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {connected ? null : (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                color: "hsl(var(--swf-danger))",
              }}
            >
              <span style={{ width: 6, height: 6, borderRadius: "50%", background: "currentColor" }} />
              未连接
            </span>
          )}
          <span style={{ color: "hsl(var(--muted-foreground))", marginLeft: "auto" }}>
            <ConnStats latency={latency} bw={bw} fps={fps} />
          </span>
        </div>
        {quality === "auto" && levelName ? (
          <div style={{ fontSize: 11, color: "hsl(var(--muted-foreground))" }}>
            自适应当前实际画质：{levelName}
          </div>
        ) : null}
        <div style={{ display: "flex", gap: 4 }}>
          {QUALITY_OPTS.map((o) => {
            const on = quality === o.value
            return (
              <button
                type="button"
                key={String(o.value)}
                onClick={() => onQualityChange(o.value)}
                style={{
                  flex: 1,
                  height: 28,
                  fontSize: 12,
                  borderRadius: 6,
                  whiteSpace: "nowrap",
                  cursor: "pointer",
                  border: on ? "1px solid hsl(var(--swf-border-strong))" : "1px solid transparent",
                  background: on ? "hsl(var(--card))" : "transparent",
                  color: on ? "hsl(var(--foreground))" : "hsl(var(--muted-foreground))",
                  fontWeight: on ? 600 : 400,
                }}
              >
                {o.label}
              </button>
            )
          })}
        </div>
      </PopoverContent>
    </Popover>
  )
}
