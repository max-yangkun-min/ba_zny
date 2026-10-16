import { create } from "zustand"

export type RenderMode = "developer" | "normal" | "lite"

export const RENDER_MODE_STORAGE_KEY = "blade-render-mode"
export const RENDER_MODE_QUERY_KEY = "render_mode"

const isBrowser = typeof window !== "undefined"

export function parseRenderMode(value: string | null | undefined): RenderMode | null {
  if (value === "lite" || value === "normal" || value === "developer") return value
  if (value === "full") return "normal"
  return null
}

function readInitialRenderMode(): RenderMode {
  if (!isBrowser) return "normal"
  const queryMode = parseRenderMode(
    new URLSearchParams(window.location.search).get(RENDER_MODE_QUERY_KEY),
  )
  if (queryMode) return queryMode
  return parseRenderMode(localStorage.getItem(RENDER_MODE_STORAGE_KEY)) ?? "normal"
}

interface RenderModeState {
  renderMode: RenderMode
  setRenderMode: (renderMode: RenderMode) => void
}

export const useRenderModeStore = create<RenderModeState>()((set) => ({
  renderMode: readInitialRenderMode(),
  setRenderMode: (renderMode) => {
    if (isBrowser) {
      localStorage.setItem(RENDER_MODE_STORAGE_KEY, renderMode)

      const url = new URL(window.location.href)
      if (parseRenderMode(url.searchParams.get(RENDER_MODE_QUERY_KEY))) {
        url.searchParams.set(RENDER_MODE_QUERY_KEY, renderMode)
        window.history.replaceState(window.history.state, "", url)
      }
    }
    set({ renderMode })
  },
}))

export function syncRenderModeFromUrl(search = isBrowser ? window.location.search : "") {
  if (!isBrowser) return
  const renderMode = parseRenderMode(new URLSearchParams(search).get(RENDER_MODE_QUERY_KEY))
  useRenderModeStore.setState({
    renderMode: renderMode ?? parseRenderMode(localStorage.getItem(RENDER_MODE_STORAGE_KEY)) ?? "normal",
  })
}

if (isBrowser) {
  window.addEventListener("popstate", () => syncRenderModeFromUrl())
}
