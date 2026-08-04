import type { PreviewTarget } from "@/agent"
import type { ComponentType } from "react"
import { Suspense, lazy } from "react"

// biome-ignore lint/suspicious/noExplicitAny: ComponentType generic requires any for dynamic module loading
function lazyNamed<TModule extends Record<string, ComponentType<any>>, TName extends keyof TModule>(
  loader: () => Promise<TModule>,
  name: TName,
) {
  return lazy(async () => ({ default: (await loader())[name] }))
}

const CardPreview = lazyNamed(() => import("./CardPreview"), "CardPreview")
const CsvPreview = lazyNamed(() => import("./CsvPreview"), "CsvPreview")
const SqlitePreview = lazyNamed(() => import("./SqlitePreview"), "SqlitePreview")
const DiffPreview = lazyNamed(() => import("./DiffPreview"), "DiffPreview")
const DocxPreview = lazyNamed(() => import("./DocxPreview"), "DocxPreview")
const FilePreview = lazyNamed(() => import("./FilePreview"), "FilePreview")
const HtmlPreview = lazyNamed(() => import("./HtmlPreview"), "HtmlPreview")
const IframePreview = lazyNamed(() => import("./IframePreview"), "IframePreview")
const DownloadPreview = lazyNamed(() => import("./DownloadPreview"), "DownloadPreview")
const ImagePreview = lazyNamed(() => import("./ImagePreview"), "ImagePreview")
const ExcelPreview = lazyNamed(() => import("./ExcelPreview"), "ExcelPreview")
const MarkdownPreview = lazyNamed(() => import("./MarkdownPreview"), "MarkdownPreview")
const PdfPreview = lazyNamed(() => import("./PdfPreview"), "PdfPreview")
const VideoPreview = lazyNamed(() => import("./VideoPreview"), "VideoPreview")
const AudioPreview = lazyNamed(() => import("./AudioPreview"), "AudioPreview")
const PptPreview = lazyNamed(() => import("./PptPreview"), "PptPreview")
const ResourceHtmlPreview = lazyNamed(() => import("./ResourceHtmlPreview"), "ResourceHtmlPreview")
const ResourceUriPreview = lazyNamed(() => import("./ResourceUriPreview"), "ResourceUriPreview")

interface Props {
  target: PreviewTarget
  className?: string
  sessionId?: string
}

export function ReadOnlyPreview({ target, className, sessionId }: Props) {
  const content = (() => {
    switch (target.type) {
      case "file":
        return <FilePreview content={target.content} title={target.title} />
      case "markdown":
        return <MarkdownPreview content={target.content} sessionId={sessionId} />
      case "image":
        return <ImagePreview src={target.content} />
      case "url":
        return <IframePreview url={target.content} />
      case "download":
        return <DownloadPreview url={target.content} title={target.title} />
      case "html":
        return <HtmlPreview content={target.content} title={target.title} />
      case "resource-html":
        return <ResourceHtmlPreview target={target} />
      case "resource-uri":
        return <ResourceUriPreview target={target} />
      case "pdf":
        return <PdfPreview url={target.content} title={target.title} />
      case "video":
        return <VideoPreview src={target.content} title={target.title} />
      case "audio":
        return <AudioPreview src={target.content} title={target.title} />
      case "ppt":
        return (
          <PptPreview
            fileUrl={target.content}
            sourceUrl={target.sourceUrl}
            title={target.title}
            fileKey={target.key}
            revision={target.revision}
          />
        )
      case "docx":
        return <DocxPreview src={target.content} />
      case "excel":
        return <ExcelPreview src={target.content} title={target.title} />
      case "csv":
        return <CsvPreview content={target.content} title={target.title} />
      case "sqlite":
        return (
          <SqlitePreview
            apiPath={target.content}
            downloadUrl={target.sourceUrl}
            title={target.title}
          />
        )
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

  return (
    <div className={`overflow-auto ${className ?? "h-full"}`}>
      <Suspense
        fallback={
          <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
            加载预览中...
          </div>
        }
      >
        {content}
      </Suspense>
    </div>
  )
}
