import { useEffect, useRef } from "react"

export function resolveMobileViewportHeight({
  innerHeight,
  visualHeight,
  visualScale,
}: {
  innerHeight: number
  visualHeight?: number
  visualScale?: number
}) {
  const isUnzoomed = visualScale == null || Math.abs(visualScale - 1) < 0.01
  const height = isUnzoomed && visualHeight && visualHeight > 0 ? visualHeight : innerHeight
  return Math.max(1, Math.round(height))
}

/**
 * Keeps a full-height mobile shell inside the actually visible viewport when
 * browser chrome or the software keyboard changes its size. Pinch zoom keeps
 * the layout viewport height so user zoom remains an accessibility feature.
 */
export function useMobileViewportHeight<T extends HTMLElement>() {
  const ref = useRef<T>(null)

  useEffect(() => {
    const viewport = window.visualViewport
    const updateHeight = () => {
      const height = resolveMobileViewportHeight({
        innerHeight: window.innerHeight,
        visualHeight: viewport?.height,
        visualScale: viewport?.scale,
      })
      ref.current?.style.setProperty("--mobile-viewport-height", `${height}px`)
    }

    updateHeight()
    window.addEventListener("resize", updateHeight)
    viewport?.addEventListener("resize", updateHeight)

    return () => {
      window.removeEventListener("resize", updateHeight)
      viewport?.removeEventListener("resize", updateHeight)
    }
  }, [])

  return ref
}
