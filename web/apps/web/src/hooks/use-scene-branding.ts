import { resolveAppScene } from "@/lib/app-scene"
import { useEffect } from "react"
import { useLocation } from "wouter"

/** 按当前场景切换浏览器标签的标题和图标。挂在路由外层，全应用只需要调用一次。 */
export function useSceneBranding() {
  const [location] = useLocation()
  const scene = resolveAppScene(location)

  useEffect(() => {
    document.title = scene.title

    let link = document.querySelector<HTMLLinkElement>("link[rel='icon']")
    if (!link) {
      link = document.createElement("link")
      link.rel = "icon"
      document.head.appendChild(link)
    }
    link.type = "image/png"
    link.href = scene.icon
  }, [scene])
}
