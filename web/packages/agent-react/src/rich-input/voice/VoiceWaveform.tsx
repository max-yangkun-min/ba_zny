interface VoiceWaveformProps {
  level: number
  color?: string
  size?: number
}

const BAR_MULTIPLIERS = [0.45, 0.75, 1, 0.75, 0.45]

export function VoiceWaveform({ level, color = "currentColor", size = 16 }: VoiceWaveformProps) {
  const barWidth = Math.max(1.5, size / 10)
  const gap = Math.max(1, size / 14)
  const maxHeight = size * 0.85
  const minHeight = Math.max(2, size / 8)

  return (
    <div
      aria-hidden="true"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap,
        height: size,
      }}
    >
      {BAR_MULTIPLIERS.map((mul, i) => {
        const h = minHeight + (maxHeight - minHeight) * Math.min(1, level * mul)
        return (
          <span
            key={i}
            style={{
              width: barWidth,
              height: h,
              borderRadius: barWidth,
              backgroundColor: color,
              transition: "height 80ms linear",
            }}
          />
        )
      })}
    </div>
  )
}
