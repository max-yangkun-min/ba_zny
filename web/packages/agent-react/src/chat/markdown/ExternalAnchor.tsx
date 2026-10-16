import { Plug } from "lucide-react"
import { useState, type ComponentPropsWithRef } from "react"
import { BrowserConnectionDialog } from "../../components/BrowserConnectionDialog"
import { useOptionalBladeClient } from "../../context"

type AnchorProps = ComponentPropsWithRef<"a">

/** 连接器登录入口使用浮层，其余链接新窗口打开并断开 opener。
 * 页内锚点（脚注引用/回链这类 `href="#fn-note"`）不能套"新窗口打开"这套
 * 逻辑——新开一个标签页访问 `#片段` 只是把整篇文档重新打开一次，不是
 * 滚动到页内位置，会破坏脚注的跳转体验。只有真正的外部链接才需要新窗口
 * + 断开 opener。*/
export function ExternalAnchor({ children, href, ...props }: AnchorProps) {
  const client = useOptionalBladeClient()
  const [connecting, setConnecting] = useState(false)
  let authorizationName: string | null = null
  if (client && href) {
    try {
      const url = new URL(href, client.options.baseUrl)
      const match = url.pathname.match(/\/connector-auth\/([^/]+)$/)
      if (match) {
        const expected = new URL(client.connectors.browserAuthorizationUrl(decodeURIComponent(match[1])))
        if (url.origin === expected.origin && url.pathname === expected.pathname) authorizationName = decodeURIComponent(match[1])
      }
    } catch { /* Leave ordinary or malformed links to the anchor renderer. */ }
  }
  if (authorizationName && client) return <>
    <button type="button" onClick={() => setConnecting(true)} className="my-1 inline-flex items-center gap-1.5 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-1.5 text-sm font-medium text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"><Plug size={14} aria-hidden="true" />{children || "连接账号"}</button>
    {connecting ? <BrowserConnectionDialog client={client} name={authorizationName} onClose={() => setConnecting(false)} /> : null}
  </>
  if (typeof href === "string" && href.startsWith("#")) {
    return (
      <a {...props} href={href}>
        {children}
      </a>
    )
  }
  return (
    <a {...props} href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}

