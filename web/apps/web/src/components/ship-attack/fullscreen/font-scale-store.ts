import { create } from "zustand"

export const FONT_SCALES = [0.85, 1, 1.15, 1.3] as const
export type FontScale = (typeof FONT_SCALES)[number]

const STORAGE_KEY = "ship-attack-fullscreen-font-scale"

function isFontScale(v: unknown): v is FontScale {
  return typeof v === "number" && (FONT_SCALES as readonly number[]).includes(v)
}

function readInitial(): FontScale {
  if (typeof window === "undefined") return 1
  const raw = window.localStorage.getItem(STORAGE_KEY)
  if (raw == null) return 1
  const parsed = Number.parseFloat(raw)
  return isFontScale(parsed) ? parsed : 1
}

interface FontScaleState {
  scale: FontScale
  setScale: (scale: FontScale) => void
  bump: (delta: 1 | -1) => void
}

export const useFontScaleStore = create<FontScaleState>()((set, get) => ({
  scale: readInitial(),
  setScale: (scale) => {
    if (typeof window !== "undefined") window.localStorage.setItem(STORAGE_KEY, String(scale))
    set({ scale })
  },
  bump: (delta) => {
    const current = get().scale
    const idx = FONT_SCALES.indexOf(current)
    const nextIdx = Math.min(FONT_SCALES.length - 1, Math.max(0, idx + delta))
    const next = FONT_SCALES[nextIdx]
    if (next === current) return
    if (typeof window !== "undefined") window.localStorage.setItem(STORAGE_KEY, String(next))
    set({ scale: next })
  },
}))
