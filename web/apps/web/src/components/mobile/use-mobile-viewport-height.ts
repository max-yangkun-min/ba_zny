import { useEffect, useRef } from "react"

interface MobileViewportMetricsInput {
  innerHeight: number
  visualHeight?: number
  visualOffsetTop?: number
  visualScale?: number
}

function isViewportUnzoomed(visualScale?: number) {
  return visualScale == null || Math.abs(visualScale - 1) < 0.01
}

export function resolveMobileViewportHeight({
  innerHeight,
  visualHeight,
  visualScale,
}: MobileViewportMetricsInput) {
  const height =
    isViewportUnzoomed(visualScale) && visualHeight && visualHeight > 0
      ? visualHeight
      : innerHeight
  return Math.max(1, Math.round(height))
}

export function resolveMobileViewportOffsetTop({
  visualOffsetTop,
  visualScale,
}: MobileViewportMetricsInput) {
  if (!isViewportUnzoomed(visualScale)) return 0
  return Math.max(0, Math.round(visualOffsetTop ?? 0))
}

export function useMobileViewportHeight<T extends HTMLElement>() {
  const ref = useRef<T>(null)

  useEffect(() => {
    const viewport = window.visualViewport
    let animationFrame = 0
    let settleTimer = 0

    const updateViewport = () => {
      const metrics = {
        innerHeight: window.innerHeight,
        visualHeight: viewport?.height,
        visualOffsetTop: viewport?.offsetTop,
        visualScale: viewport?.scale,
      }
      const element = ref.current
      element?.style.setProperty(
        "--mobile-viewport-height",
        `${resolveMobileViewportHeight(metrics)}px`,
      )
      element?.style.setProperty(
        "--mobile-viewport-offset-top",
        `${resolveMobileViewportOffsetTop(metrics)}px`,
      )
    }

    const keepFocusedControlVisible = () => {
      const shell = ref.current
      const focused = document.activeElement
      if (
        !shell ||
        !(focused instanceof HTMLElement) ||
        !shell.contains(focused) ||
        !focused.matches('input, textarea, select, [contenteditable="true"]')
      ) {
        return
      }
      focused.scrollIntoView({ block: "nearest", inline: "nearest" })
    }

    const scheduleUpdate = () => {
      updateViewport()
      cancelAnimationFrame(animationFrame)
      window.clearTimeout(settleTimer)
      animationFrame = requestAnimationFrame(updateViewport)
      settleTimer = window.setTimeout(() => {
        updateViewport()
        keepFocusedControlVisible()
      }, 120)
    }

    scheduleUpdate()
    window.addEventListener("resize", scheduleUpdate)
    window.addEventListener("orientationchange", scheduleUpdate)
    viewport?.addEventListener("resize", scheduleUpdate)
    viewport?.addEventListener("scroll", scheduleUpdate)

    return () => {
      cancelAnimationFrame(animationFrame)
      window.clearTimeout(settleTimer)
      window.removeEventListener("resize", scheduleUpdate)
      window.removeEventListener("orientationchange", scheduleUpdate)
      viewport?.removeEventListener("resize", scheduleUpdate)
      viewport?.removeEventListener("scroll", scheduleUpdate)
    }
  }, [])

  return ref
}
