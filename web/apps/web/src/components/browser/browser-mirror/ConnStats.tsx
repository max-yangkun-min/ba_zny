import { fmtRate } from "./browser-mirror-utils"

export function ConnStats({ latency, bw, fps }: { latency: number | null; bw: number; fps: number }) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "flex-end",
        gap: 6,
        width: "12.5em",
        overflow: "hidden",
        whiteSpace: "nowrap",
      }}
    >
      <span>{latency == null ? "—" : `${latency}ms`}</span>
      <span>·</span>
      <span>{fmtRate(bw)}</span>
      <span>·</span>
      <span>{fps}fps</span>
    </span>
  )
}
