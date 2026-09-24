import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { ChevronDown } from "lucide-react"
import { toolBtn } from "./browser-mirror-styles"
import { QUALITY_OPTS, type Quality } from "./browser-mirror-utils"
import { ConnStats } from "./ConnStats"

// 连接状态 + 画质档位的常驻触发器，点开弹出四档选项和延迟/码率/fps 统计。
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
          {/* 连上是预期状态，不带信息量，不占位置；只有断开才出现——正常时不用
              一直提醒"你连着呢"，只在异常时才需要显式提示。 */}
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
          {/* 和触发器同一条原则：连上是预期状态不占位置，只有断开才出现。
              统计数字用 marginLeft:auto 自己贴右——不靠 justify-content:space-between，
              不然左边这个状态提示一隐藏，右边就跟着从右对齐掉回左对齐。 */}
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
                  // 选中态用描边凸起而不是实心：规范要求一屏之内实心深色块最多一个，
                  // 那一个已经给了「发布到应用市场」（挪进 popover 也不例外）。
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
