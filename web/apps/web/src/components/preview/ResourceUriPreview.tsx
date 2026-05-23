import { ResourceIframe, type PreviewTarget, type UiMeta } from "@blade-hq/agent-kit/react"
import { IframePreview } from "./IframePreview"

function buildUi(target: PreviewTarget): UiMeta {
  return {
    resourceUri: target.content,
    target: "preview",
    height: 240,
    title: target.title,
  }
}

export function ResourceUriPreview({ target }: { target: PreviewTarget }) {
  if (!target.bridgeSessionId) {
    return <IframePreview url={target.content} />
  }

  return (
    <div className="h-full p-3">
      <ResourceIframe ui={buildUi(target)} sessionId={target.bridgeSessionId} />
    </div>
  )
}
