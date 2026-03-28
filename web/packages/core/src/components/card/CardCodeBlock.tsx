import type { JSX } from "react"
import { useIsCodeFenceIncomplete } from "streamdown"
import type { ExtraProps } from "streamdown"
import { CardJSON } from "../../lib/card-registry"
import { normalizeCodeLanguage, useHighlightedCodeHtml } from "../../lib/code-highlight"
import { CardRenderer } from "./CardRenderer"

type CodeProps = JSX.IntrinsicElements["code"] & ExtraProps

export function CardCodeBlock({ className, children, node, ...props }: CodeProps) {
  const isIncomplete = useIsCodeFenceIncomplete()
  const match = /language-(\S+)/.exec(className || "")
  const lang = match?.[1]
  const isInline = !className
  const raw = String(children ?? "")
  const normalizedLang = normalizeCodeLanguage(lang)
  const { highlightedHtml } = useHighlightedCodeHtml(raw, normalizedLang)

  if (!isInline && CardJSON.isCardsLanguage(lang)) {
    return (
      <CardRenderer
        raw={raw}
        blockPosition={node?.position?.start?.line}
        isCodeFenceIncomplete={isIncomplete}
      />
    )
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
