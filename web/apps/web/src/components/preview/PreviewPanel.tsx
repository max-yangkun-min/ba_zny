import type { PreviewTarget } from "@agent/core"
import { useUiStore } from "@agent/core"
import { X } from "lucide-react"
import type { ComponentType } from "react"
import { Suspense, lazy } from "react"
import { cn } from "../../lib/utils"

// biome-ignore lint/suspicious/noExplicitAny: ComponentType generic requires any for dynamic module loading
function lazyNamed<TModule extends Record<string, ComponentType<any>>, TName extends keyof TModule>(
  loader: () => Promise<TModule>,
  name: TName,
) {
  return lazy(async () => ({ default: (await loader())[name] }))
}

const CardPreview = lazyNamed(() => import("./CardPreview"), "CardPreview")
const CsvPreview = lazyNamed(() => import("./CsvPreview"), "CsvPreview")
const DiffPreview = lazyNamed(() => import("./DiffPreview"), "DiffPreview")
const DocxPreview = lazyNamed(() => import("./DocxPreview"), "DocxPreview")
const FilePreview = lazyNamed(() => import("./FilePreview"), "FilePreview")
const HtmlPreview = lazyNamed(() => import("./HtmlPreview"), "HtmlPreview")
const IframePreview = lazyNamed(() => import("./IframePreview"), "IframePreview")
const ImagePreview = lazyNamed(() => import("./ImagePreview"), "ImagePreview")
const ExcelPreview = lazyNamed(() => import("./ExcelPreview"), "ExcelPreview")
const MarkdownPreview = lazyNamed(() => import("./MarkdownPreview"), "MarkdownPreview")
const PdfPreview = lazyNamed(() => import("./PdfPreview"), "PdfPreview")
const ResourceHtmlPreview = lazyNamed(() => import("./ResourceHtmlPreview"), "ResourceHtmlPreview")
const ResourceUriPreview = lazyNamed(() => import("./ResourceUriPreview"), "ResourceUriPreview")

function PreviewContent({ target }: { target: PreviewTarget }) {
  const content = (() => {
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
        return <HtmlPreview content={target.content} />
      case "resource-html":
        return <ResourceHtmlPreview target={target} />
      case "resource-uri":
        return <ResourceUriPreview target={target} />
      case "pdf":
        return <PdfPreview url={target.content} title={target.title} />
      case "docx":
        return <DocxPreview src={target.content} />
      case "excel":
        return <ExcelPreview src={target.content} title={target.title} />
      case "csv":
        return <CsvPreview content={target.content} title={target.title} />
      case "card":
        return <CardPreview content={target.content} />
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
  })()

  return <Suspense fallback={<PreviewLoading />}>{content}</Suspense>
}

function PreviewLoading() {
  return (
    <div className="flex h-full items-center justify-center px-6 text-sm text-[hsl(var(--muted-foreground))]">
      <p>加载预览中...</p>
    </div>
  )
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

  return (
    <div className="flex h-full flex-col">
      {/* Tab bar */}
      <div className="flex items-center border-b overflow-x-auto">
        <div className="flex flex-1 min-w-0">
          {artifacts.length > 0 ? (
            artifacts.map((art, i) => (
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
            ))
          ) : (
            <div className="px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))]">暂无预览</div>
          )}
        </div>
        <button
          type="button"
          onClick={clearAll}
          disabled={artifacts.length === 0}
          className="shrink-0 p-1.5 hover:bg-[hsl(var(--accent))] rounded"
          title="关闭全部"
        >
          <X size={14} />
        </button>
      </div>
      {/* Content */}
      <div className="relative min-h-0 flex-1">
        <div className="h-full overflow-auto">
          {active ? (
            <PreviewContent target={active} />
          ) : (
            <div className="flex h-full items-center justify-center px-6 text-sm text-[hsl(var(--muted-foreground))]">
              <p>暂无预览</p>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
