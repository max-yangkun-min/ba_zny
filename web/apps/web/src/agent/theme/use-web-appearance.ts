import { useEffect, useState } from "react"

function readAppearance(): { theme: "dark" | "light"; styleTheme: string } {
  const root = document.documentElement
  return {
    theme: root.dataset.theme === "dark" ? "dark" : "light",
    styleTheme: root.dataset.styleTheme ?? "default",
  }
}

/** Observe the applied appearance, including system/branding changes and CSS load. */
export function useWebAppearance() {
  const [appearance, setAppearance] = useState(readAppearance)
  useEffect(() => {
    const update = () => setAppearance(readAppearance())
    const observer = new MutationObserver(update)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-style-theme"] })
    update()
    return () => observer.disconnect()
  }, [])
  return appearance
}
