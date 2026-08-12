import { create } from "zustand"

export type RenderMode = "lite" | "full"

export const RENDER_MODE_STORAGE_KEY = "blade-render-mode"
export const RENDER_MODE_QUERY_KEY = "render_mode"

const isBrowser = typeof window !== "undefined"

export function parseRenderMode(value: string | null | undefined): RenderMode | null {
  if (value === "lite" || value === "full") return value
  return null
}

function readInitialRenderMode(): RenderMode {
  if (!isBrowser) return "full"
  const queryMode = parseRenderMode(
    new URLSearchParams(window.location.search).get(RENDER_MODE_QUERY_KEY),
  )
  if (queryMode) {
    localStorage.setItem(RENDER_MODE_STORAGE_KEY, queryMode)
    return queryMode
  }
  return parseRenderMode(localStorage.getItem(RENDER_MODE_STORAGE_KEY)) ?? "full"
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

      // URL 中已有显示模式时同步更新，避免用户从设置切换后刷新又被旧 query 覆盖。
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
  if (!renderMode) return
  localStorage.setItem(RENDER_MODE_STORAGE_KEY, renderMode)
  useRenderModeStore.setState({ renderMode })
}

if (isBrowser) {
  window.addEventListener("popstate", () => syncRenderModeFromUrl())
}
