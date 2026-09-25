import type { ComponentPropsWithRef } from "react"

type AnchorProps = ComponentPropsWithRef<"a">

/** 链接一律新窗口打开并断开 opener，SDK 不接管站内跳转。
 * 页内锚点（脚注引用/回链这类 `href="#fn-note"`）不能套"新窗口打开"这套
 * 逻辑——新开一个标签页访问 `#片段` 只是把整篇文档重新打开一次，不是
 * 滚动到页内位置，会破坏脚注的跳转体验。只有真正的外部链接才需要新窗口
 * + 断开 opener。*/
export function ExternalAnchor({ children, href, ...props }: AnchorProps) {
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

