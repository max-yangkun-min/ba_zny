import type { PreviewTarget } from "@/agent"
import { AudioPreview } from "./AudioPreview"
import { CardPreview } from "./CardPreview"
import { CsvPreview } from "./CsvPreview"
import { DiffPreview } from "./DiffPreview"
import { DocxPreview } from "./DocxPreview"
import { DownloadPreview } from "./DownloadPreview"
import { ExcelPreview } from "./ExcelPreview"
import { FilePreview } from "./FilePreview"
import { HtmlPreview } from "./HtmlPreview"
import { IframePreview } from "./IframePreview"
import { ImagePreview } from "./ImagePreview"
import { MarkdownPreview } from "./MarkdownPreview"
import { PdfPreview } from "./PdfPreview"
import { PptPreview } from "./PptPreview"
import { ResourceHtmlPreview } from "./ResourceHtmlPreview"
import { ResourceUriPreview } from "./ResourceUriPreview"
import { SqlitePreview } from "./SqlitePreview"
import { VideoPreview } from "./VideoPreview"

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
      {content}
    </div>
  )
}
