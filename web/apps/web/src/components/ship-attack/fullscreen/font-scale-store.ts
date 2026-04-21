import { create } from "zustand"
import { persist } from "zustand/middleware"

export const FONT_SCALES = [0.85, 1, 1.15, 1.3] as const
export type FontScale = (typeof FONT_SCALES)[number]

function isFontScale(v: unknown): v is FontScale {
  return typeof v === "number" && (FONT_SCALES as readonly number[]).includes(v)
}

interface FontScaleState {
  scale: FontScale
  setScale: (scale: FontScale) => void
  bump: (delta: 1 | -1) => void
}

export const useFontScaleStore = create<FontScaleState>()(
  persist(
    (set, get) => ({
      scale: 1,
      setScale: (scale) => set({ scale }),
      bump: (delta) => {
        const current = get().scale
        const idx = FONT_SCALES.indexOf(current)
        const nextIdx = Math.min(FONT_SCALES.length - 1, Math.max(0, idx + delta))
        const next = FONT_SCALES[nextIdx]
        if (next !== current) set({ scale: next })
      },
    }),
    {
      name: "ship-attack-fullscreen-font-scale",
      // 历史版本存的是裸数字（"1.15"），现在 persist 会存 JSON（{state:{scale:1.15},version:0}）。
      // 用 merge 做一次 one-shot 兼容：读取时若 persisted state 不合法，回落 scale=1。
      merge: (persistedState, currentState) => {
        const persisted = persistedState as Partial<FontScaleState> | undefined
        const scale = isFontScale(persisted?.scale) ? persisted.scale : 1
        return { ...currentState, scale }
      },
    },
  ),
)
