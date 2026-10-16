import { Loader2 } from "lucide-react"
import { toolBtn } from "./browser-mirror-styles"


export function ConnectingOverlay() {
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        color: "#9aa4ae",
        fontSize: 13,
        pointerEvents: "none",
      }}
    >
      <Loader2 size={20} className="animate-spin" />
      <span>正在连接浏览器…</span>
    </div>
  )
}

export function DormantOverlay({
  wakeError,
  wakePending,
  onWake,
}: {
  wakeError: string
  wakePending: boolean
  onWake: () => void
}) {
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 10,
        padding: 24,
        background: "rgba(0,0,0,.72)",
        color: "#d8dee9",
        fontSize: 13,
        textAlign: "center",
      }}
    >
      <strong style={{ fontSize: 14 }}>浏览器已休眠</strong>
      <span>长时间未使用的浏览器已自动关闭。智能体再次使用后，可以重新连接。</span>
      {wakeError ? <span style={{ color: "#ffb4a8" }}>{wakeError}</span> : null}
      <button
        type="button"
        disabled={wakePending}
        onClick={() => {
          onWake()
        }}
        style={{
          ...toolBtn,
          borderColor: "#6e7681",
          color: "#f0f3f6",
          opacity: wakePending ? 0.65 : 1,
          cursor: wakePending ? "wait" : "pointer",
        }}
      >
        {wakePending ? "正在恢复…" : "重新连接"}
      </button>
    </div>
  )
}

export function HealthOverlay({
  healthMsg,
  wakeError,
  pollStopped,
  wakePending,
  onWake,
}: {
  healthMsg: string
  wakeError: string
  pollStopped: boolean
  wakePending: boolean
  onWake: () => void
}) {
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
      }}
    >
      <div
        style={{
          maxWidth: 520,
          padding: "12px 16px",
          borderRadius: 8,
          background: "rgba(0,0,0,.72)",
          border: "1px solid #f8514955",
          color: "#ffb4a8",
          fontSize: 13,
          lineHeight: 1.6,
          textAlign: "center",
        }}
      >
        浏览器启动失败
        <br />
        {healthMsg}
        {wakeError ? (
          <>
            <br />
            {wakeError}
          </>
        ) : null}
        {pollStopped ? (
          <div style={{ marginTop: 10 }}>
            <button
              type="button"
              disabled={wakePending}
              onClick={() => {
                onWake()
              }}
              style={{
                ...toolBtn,
                borderColor: "#6e7681",
                color: "#f0f3f6",
                opacity: wakePending ? 0.65 : 1,
                cursor: wakePending ? "wait" : "pointer",
              }}
            >
              {wakePending ? "正在恢复…" : "重新连接"}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}
