import { ResourceIframe, type PreviewTarget, type UiMeta } from "@blade-hq/agent-kit/react"
import { HtmlPreview } from "./HtmlPreview"

function buildUi(target: PreviewTarget): UiMeta {
  return {
    resourceHTML: target.content,
    target: "preview",
    height: 240,
    title: target.title,
  }
}

export function ResourceHtmlPreview({ target }: { target: PreviewTarget }) {
  if (!target.bridgeSessionId) {
    return <HtmlPreview content={target.content} />
  }

  return (
    <div className="h-full p-3">
      <ResourceIframe ui={buildUi(target)} sessionId={target.bridgeSessionId} />
    </div>
  )
}
