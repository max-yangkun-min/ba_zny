import { ArrowRight } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type { TabInfo } from "./browser-api"
import { toolBtn } from "./browser-mirror-styles"
import { type Quality, fmtRecordingTime, isHomeUrl, smartUrl } from "./browser-mirror-utils"
import { QualityPopover } from "./QualityPopover"

// 地址栏：后退/前进/刷新/主页、连接状态与画质、录屏提示、网址输入。
// 所有导航动作经 onAct 发出，是否已接管的判断在调用方。
export function BrowserAddressBar({
  tabs,
  target,
  onAct,
  connected,
  quality,
  onQualityChange,
  levelName,
  latency,
  bw,
  fps,
  recording,
  recordingElapsedMs,
}: {
  tabs: TabInfo[]
  target: string
  onAct: (suffix: string, body?: unknown) => void
  connected: boolean
  quality: Quality
  onQualityChange: (v: Quality) => void
  levelName: string
  latency: number | null
  bw: number
  fps: number
  recording: boolean
  recordingElapsedMs: number
}) {
  const [url, setUrl] = useState("")
  const addrFocused = useRef(false)

  useEffect(() => {
    if (addrFocused.current) return
    const t = tabs.find((x) => x.id === target)
    // 导航主页与空白页地址栏都显示为空
    if (t) setUrl(t.url === "about:blank" || isHomeUrl(t.url) ? "" : t.url)
  }, [target, tabs])

  const navigate = () => {
    if (!url) return
    onAct("navigate", { url: smartUrl(url) })
  }

  // 地址栏：连接状态 + 画质档位合并成一个常驻触发器，点开弹出面板才展示四档
  // 选项和统计数字——四档横排本身不再挤在这条行里，容器被拖窄也不会再把
  // 中文标签压到逐字换行（原来的画质四连按钮 + 独立统计行就是被这样挤爆的）。
  return (
    <div
      className="browser-mirror-address-row"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 4,
        padding: "6px 8px",
        flex: "0 0 auto",
        // 各按钮已经 flexShrink:0 不再被压变形，但真拖到极窄时行内容总宽度还是会
        // 超出面板——横向滚动兜底，不然超出部分会被外层直接裁掉、看不见也点不到。
        overflowX: "auto",
      }}
    >
      <button
        type="button"
        onClick={() => onAct("back")}
        title="后退"
        className="browser-mirror-tool-btn"
        style={toolBtn}
      >
        ←
      </button>
      <button
        type="button"
        onClick={() => onAct("forward")}
        title="前进"
        className="browser-mirror-tool-btn"
        style={toolBtn}
      >
        →
      </button>
      <button
        type="button"
        onClick={() => onAct("reload")}
        title="刷新"
        className="browser-mirror-tool-btn"
        style={toolBtn}
      >
        ⟳
      </button>
      <button
        type="button"
        onClick={() => onAct("navigate", { url: "home" })}
        title="回到导航起始页"
        className="browser-mirror-tool-btn"
        style={{ ...toolBtn, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" style={{ display: "block" }}>
          <path d="M3 11.5 L12 4 L21 11.5" />
          <path d="M5.5 10 V19.5 H18.5 V10" />
        </svg>
      </button>
      <QualityPopover
        connected={connected}
        quality={quality}
        onQualityChange={onQualityChange}
        levelName={levelName}
        latency={latency}
        bw={bw}
        fps={fps}
      />
      {recording ? (
        <output
          title="智能体正在录制当前浏览器操作"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            flexShrink: 0,
            whiteSpace: "nowrap",
            color: "hsl(var(--swf-danger))",
            fontSize: 12,
            fontVariantNumeric: "tabular-nums",
          }}
        >
          <span
            aria-hidden="true"
            style={{ width: 7, height: 7, borderRadius: "50%", background: "currentColor" }}
          />
          正在录屏 {fmtRecordingTime(recordingElapsedMs)}
        </output>
      ) : null}
      <input
        placeholder="输入网址后回车，如 http://localhost:5173"
        value={url}
        style={{
          // 不设 maxWidth：让输入框吃掉行内剩余空间，「前往」才能贴住面板右边界
          // （marginLeft:auto 会在宽面板上拉出巨大空隙，不设上限则输入框自己撑满，
          // 「前往」紧跟在后面，天然贴右）。背景用专门的 --input token（比地址栏
          // 背景更深一档），不然和周围一样透明，看不出这是个能点进去输入的框。
          flex: "1 1 260px",
          minWidth: 110,
          height: 26,
          padding: "0 8px",
          fontSize: 12,
          borderRadius: 6,
          border: "1px solid var(--border, #3d444d)",
          background: "hsl(var(--input))",
          color: "var(--foreground, #e6e6e6)",
        }}
        onChange={(e) => setUrl(e.target.value)}
        onFocus={() => {
          addrFocused.current = true
        }}
        onBlur={() => {
          addrFocused.current = false
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") navigate()
        }}
      />
      <button
        type="button"
        onClick={navigate}
        title="前往"
        aria-label="前往"
        className="browser-mirror-tool-btn"
        style={{ ...toolBtn, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
      >
        <ArrowRight size={14} />
      </button>
    </div>
  )
}
