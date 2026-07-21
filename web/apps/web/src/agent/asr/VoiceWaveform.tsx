interface VoiceWaveformProps {
  /** RMS 幅度 0..1 */
  level: number
  /** 线条颜色；默认跟随 currentColor */
  color?: string
  /** 按钮直径参考值，决定波形尺寸 */
  size?: number
}

// 五根竖条，中间最高、两边递减。每根用不同的乘数制造错落感，但都由同一个 level 驱动：
// 说话时整体跃起，静音时平直。CSS transform 让浏览器走 GPU 合成层，100ms 一次的
// setState 足够顺。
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
