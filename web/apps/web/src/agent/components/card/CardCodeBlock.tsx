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
