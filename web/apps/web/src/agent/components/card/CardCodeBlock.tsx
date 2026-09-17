import type { ComponentPropsWithoutRef } from "react"
import { CardJSON } from "../../lib/card-registry"
import { normalizeCodeLanguage, useHighlightedCodeHtml } from "../../lib/code-highlight"
import { CardRenderer } from "./CardRenderer"

type CodeProps = ComponentPropsWithoutRef<"code"> & { "data-block-offset"?: number }

export function CardCodeBlock({ className, children, "data-block-offset": blockOffset, ...props }: CodeProps) {
  const match = /language-(\S+)/.exec(className || "")
  const lang = match?.[1]
  const isInline = !className
  const raw = String(children ?? "")
  const normalizedLang = normalizeCodeLanguage(lang)
  const { highlightedHtml } = useHighlightedCodeHtml(raw, normalizedLang)

  if (!isInline && CardJSON.isCardsLanguage(lang)) {
    // 增量渲染器不像 streamdown 那样通过 context 广播"当前代码块是否还在
    // 流式增长"——`CardRenderer` 自己会在 JSON 解析失败时按内容形态兜底
    // 判断是否仍在流式（`looksIncomplete`），少的只是"提前一步立即显示
    // 加载态"这个快捷路径，不影响最终一定会正确渲染。
    return <CardRenderer raw={raw} blockPosition={blockOffset} />
  }

  if (!isInline && highlightedHtml) {
    return (
      <code
        className={className}
        {...props}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: syntax highlighting output is generated locally
        dangerouslySetInnerHTML={{ __html: highlightedHtml }}
      />
    )
  }

  return (
    <code className={className} {...props}>
      {children}
    </code>
  )
}
