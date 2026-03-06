import type { PreviewTarget } from "@agent/core"
import { useUiStore } from "@agent/core"
import { X } from "lucide-react"
import { cn } from "../../lib/utils"
import { DiffPreview } from "./DiffPreview"
import { FilePreview } from "./FilePreview"
import { IframePreview } from "./IframePreview"
import { ImagePreview } from "./ImagePreview"
import { MarkdownPreview } from "./MarkdownPreview"

function PreviewContent({ target }: { target: PreviewTarget }) {
  switch (target.type) {
    case "file":
      return <FilePreview content={target.content} title={target.title} />
    case "markdown":
      return <MarkdownPreview content={target.content} />
    case "image":
      return <ImagePreview src={target.content} />
    case "url":
      return <IframePreview url={target.content} />
    case "html":
      return <IframePreview html={target.content} />
    case "pdf":
      return <IframePreview url={target.content} />
    case "diff":
      return (
        <DiffPreview
          oldContent={target.oldContent ?? ""}
          newContent={target.content}
          title={target.title}
        />
      )
    default:
      return <FilePreview content={target.content} title={target.title} />
  }
}

interface Props {
  artifacts: PreviewTarget[]
  activeIndex: number
}

export function PreviewPanel({ artifacts, activeIndex }: Props) {
  const setActive = useUiStore((s) => s.setActiveArtifact)
  const closeArtifact = useUiStore((s) => s.closeArtifact)
  const clearAll = useUiStore((s) => s.clearArtifacts)

  const active = artifacts[activeIndex]
  if (!active) return null

  return (
    <div className="flex h-full flex-col">
      {/* Tab bar */}
      <div className="flex items-center border-b overflow-x-auto">
        <div className="flex flex-1 min-w-0">
          {artifacts.map((art, i) => (
            <div
              key={`${art.key ?? art.title ?? "tab"}-${i}`}
              role="tab"
              tabIndex={0}
              onClick={() => setActive(i)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") setActive(i)
              }}
              className={cn(
                "group flex items-center gap-1 border-r px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer",
                i === activeIndex
                  ? "bg-[hsl(var(--background))] text-[hsl(var(--foreground))]"
                  : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]",
              )}
            >
              <span className="truncate max-w-[120px]">{art.title ?? art.type}</span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  closeArtifact(i)
                }}
                className="ml-1 rounded p-0.5 opacity-0 group-hover:opacity-100 hover:bg-[hsl(var(--accent))] transition-opacity"
              >
                <X size={10} />
              </button>
            </div>
          ))}
        </div>
        <button
          type="button"
          onClick={clearAll}
          className="shrink-0 p-1.5 hover:bg-[hsl(var(--accent))] rounded"
          title="Close all"
        >
          <X size={14} />
        </button>
      </div>
      {/* Content */}
      <div className="flex-1 overflow-auto">
        <PreviewContent target={active} />
      </div>
    </div>
  )
}
