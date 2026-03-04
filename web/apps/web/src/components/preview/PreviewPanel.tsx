import type { PreviewTarget } from "@agent/core"
import { useUiStore } from "@agent/core"
import { X } from "lucide-react"
import { FilePreview } from "./FilePreview"
import { IframePreview } from "./IframePreview"
import { ImagePreview } from "./ImagePreview"
import { MarkdownPreview } from "./MarkdownPreview"

export function PreviewPanel({ target }: { target: PreviewTarget }) {
  const setPreview = useUiStore((s) => s.setPreviewTarget)

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b px-3 py-2">
        <span className="truncate text-sm font-medium">{target.title ?? target.type}</span>
        <button
          type="button"
          onClick={() => setPreview(null)}
          className="p-0.5 hover:bg-[hsl(var(--accent))] rounded"
        >
          <X size={14} />
        </button>
      </div>
      <div className="flex-1 overflow-auto">
        {target.type === "file" && <FilePreview content={target.content} title={target.title} />}
        {target.type === "markdown" && <MarkdownPreview content={target.content} />}
        {target.type === "image" && <ImagePreview src={target.content} />}
        {target.type === "url" && <IframePreview url={target.content} />}
      </div>
    </div>
  )
}
