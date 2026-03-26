import type { JSX } from "react"
import { useIsCodeFenceIncomplete } from "streamdown"
import type { ExtraProps } from "streamdown"
import { CardJSON } from "../../lib/card-registry"
import { CardRenderer } from "./CardRenderer"

type CodeProps = JSX.IntrinsicElements["code"] & ExtraProps

export function CardCodeBlock({ className, children, node, ...props }: CodeProps) {
  const isIncomplete = useIsCodeFenceIncomplete()
  const match = /language-(\S+)/.exec(className || "")
  const lang = match?.[1]
  const isInline = !className

  if (!isInline && CardJSON.isCardsLanguage(lang)) {
    const raw = String(children ?? "")
    return (
      <CardRenderer
        raw={raw}
        blockPosition={node?.position?.start?.line}
        isCodeFenceIncomplete={isIncomplete}
      />
    )
  }

  return (
    <code className={className} {...props}>
      {children}
    </code>
  )
}
