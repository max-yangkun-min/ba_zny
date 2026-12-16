/** 嵌在父页面里时，认不到人就继续等，不进登录页。 */

export const EMBED_AUTH_RETRY_MS = 2000

export function isEmbeddedAuthFrame(): boolean {
  if (typeof window === "undefined") return false
  try {
    const params = new URLSearchParams(window.location.search)
    if (params.get("iframe") === "1") return true
    return window.parent != null && window.parent !== window
  } catch {
    return true
  }
}

export function isExplicitLogoutLanding(): boolean {
  if (typeof window === "undefined") return false
  return window.location.pathname === "/login"
    && new URLSearchParams(window.location.search).get("logged_out") === "1"
}

export function waitForEmbedAuth(): boolean {
  return isEmbeddedAuthFrame() && !isExplicitLogoutLanding()
}
