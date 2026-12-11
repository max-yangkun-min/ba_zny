import militaryStylesUrl from "./styles/military.css?url"
import win98StylesUrl from "./styles/win98.css?url"
import znyStylesUrl from "./styles/zny.css?url"
import { setStyleTheme } from "../stores/ui-store"

// URL imports emit separate assets; they do not fetch or inject styles at startup.
const styles: Record<string, string> = { military: militaryStylesUrl, win98: win98StylesUrl, zny: znyStylesUrl }

/** Keep the current surface mounted while the selected appearance loads. */
export function applyStyleTheme(theme: string, onError: () => void): () => void {
  const root = document.documentElement
  const clear = () => {
    root.removeAttribute("data-style-theme")
    setStyleTheme("default")
  }
  const url = styles[theme]
  if (!url) { clear(); return clear }
  const link = document.createElement("link")
  link.rel = "stylesheet"
  link.href = url
  link.dataset.styleTheme = theme
  link.onload = () => {
    root.dataset.styleTheme = theme
    setStyleTheme(theme === "win98" ? "win98" : theme === "zny" ? "zny" : "military")
  }
  link.onerror = () => { clear(); onError() }
  document.head.append(link)
  return () => { link.onload = null; link.onerror = null; clear(); link.remove() }
}
