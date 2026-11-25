import { applyAgentAppearance, resolveAppScene } from "@/lib/app-scene"
import { useAgentAppearanceQuery } from "@/agent/api/public-config"
import { PUBLIC_ASSET_RECOVERY_INTERVAL } from "@/lib/public-assets"
import { useLayoutEffect } from "react"
import { useLocation } from "wouter"

export function updateDocumentBranding(title: string, icon: string, fallbackIcon: string) {
  document.title = title

  let link = document.querySelector<HTMLLinkElement>("link[rel='icon']")
  if (!link) {
    link = document.createElement("link")
    link.rel = "icon"
    document.head.appendChild(link)
  }
  link.removeAttribute("type")
  let retryTimer: number | undefined
  const handleIconError = () => {
    link.onerror = null
    link.href = fallbackIcon
    retryTimer = window.setTimeout(() => {
      retryTimer = undefined
      link.onerror = handleIconError
      link.href = icon
    }, PUBLIC_ASSET_RECOVERY_INTERVAL)
  }
  link.onerror = handleIconError
  link.href = icon

  return () => {
    if (retryTimer !== undefined) window.clearTimeout(retryTimer)
    if (link.onerror === handleIconError) link.onerror = null
  }
}

/** 按当前场景切换浏览器标签的标题和图标。挂在路由外层，全应用只需要调用一次。 */
export function useSceneBranding() {
  const [location] = useLocation()
  const { appearance: branding, isPending } = useAgentAppearanceQuery()
  const defaultScene = resolveAppScene(location)
  const scene = applyAgentAppearance(defaultScene, branding)
  const title = scene.id === "assistant" ? branding.browserTitle : scene.title
  const icon = scene.id === "assistant" ? branding.faviconUrl : scene.icon

  useLayoutEffect(() => {
    // Leave the HTML title in place until the first response (or terminal error).
    if (isPending) return
    return updateDocumentBranding(title, icon, defaultScene.icon)
  }, [defaultScene.icon, icon, isPending, title])
}
