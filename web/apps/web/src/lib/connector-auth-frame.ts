import type { BladeClientOptions } from "@blade-hq/agent-client"

export function connectorFrameClientOptions(): Pick<BladeClientOptions, "baseUrl" | "token" | "socketToken" | "tokenStorage"> {
 return { baseUrl: window.location.origin + (getConnectorAuthBasePath(window.location.pathname) ?? ""), token: () => null, socketToken: () => null, tokenStorage: "memory" }
}

export function isValidConnectorParentOrigin(value: string): boolean {
 try {
  const url=new URL(value)
  return ["http:","https:","chrome-extension:","moz-extension:"].includes(url.protocol) && Boolean(url.host) && `${url.protocol}//${url.host}`===value
 } catch {return false}
}

export function getConnectorAuthBasePath(path: string): string | null {
 // Wouter matches URI-decoded paths case-insensitively. Keep the backend
 // prefix encoded so Router and API URLs each decode it exactly once.
 const segments=path.split("/")
 while(segments.length && segments[segments.length-1]==="")segments.pop()
 if(segments.length<3)return null
 let marker=segments[segments.length-2] ?? ""
 try {marker=decodeURI(marker)} catch { /* Match the router's raw-path fallback. */ }
 return marker.toLowerCase()==="connector-auth" ? segments.slice(0,-2).join("/") : null
}
export const isConnectorAuthFrame = window.parent !== window && getConnectorAuthBasePath(window.location.pathname)!==null

export function receiveConnectorFrameIdentity(): Promise<string | null> {
  const params = new URLSearchParams(window.location.search)
  const nonce = params.get("handoff")
  const parentOrigin = params.get("parent_origin")
  if (!nonce || !parentOrigin || !isValidConnectorParentOrigin(parentOrigin)) return Promise.reject(new Error("登录入口无效，请从连接器设置重新打开"))
  return new Promise((resolve, reject) => {
    const cleanup = () => { window.clearTimeout(timeout); window.removeEventListener("message", receive) }
    const receive = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== parentOrigin || event.data?.type !== "blade:connector-auth-identity" || event.data?.nonce !== nonce) return
      if (event.data.token !== null && typeof event.data.token !== "string") return
      // A cross-origin parent must prove the initiating bearer identity. A
      // null token could otherwise fall back to ambient Blade cookies.
      if (parentOrigin !== window.location.origin && (typeof event.data.token !== "string" || !event.data.token.trim())) return
      cleanup()
      resolve(event.data.token)
    }
    const timeout = window.setTimeout(() => { cleanup(); reject(new Error("登录入口已过期，请返回连接器重新打开")) }, 60_000)
    window.addEventListener("message", receive)
    window.parent.postMessage({ type: "blade:connector-auth-ready", nonce }, parentOrigin)
  })
}
