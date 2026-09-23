import type { PreviewTarget } from "@/agent"
import { Suspense } from "react"
import { AudioPreview } from "./AudioPreview"
import { ChunkErrorBoundary } from "../common/ChunkErrorBoundary"
import { CardPreview } from "./CardPreview"
import { CsvPreview } from "./CsvPreview"
import { DiffPreview } from "./DiffPreview"
import { DownloadPreview } from "./DownloadPreview"
import { FilePreview } from "./FilePreview"
import { HtmlPreview } from "./HtmlPreview"
import { IframePreview } from "./IframePreview"
import { ImagePreview } from "./ImagePreview"
import { MarkdownPreview } from "./MarkdownPreview"
import { PdfPreview } from "./PdfPreview"
import { PreviewLoading } from "./PreviewLoading"
import { LazyDocxPreview, LazyExcelPreview, LazyPptPreview } from "./preview-loaders"
import { ResourceHtmlPreview } from "./ResourceHtmlPreview"
import { ResourceUriPreview } from "./ResourceUriPreview"
import { isHtmlFilePreview, ManualHtmlPreview } from "./ManualHtmlPreview"
import { SessionFilePreview } from "./SessionFilePreview"
import { SqlitePreview } from "./SqlitePreview"
import { VideoPreview } from "./VideoPreview"

interface Props {
  target: PreviewTarget
  className?: string
  sessionId?: string
}

function ReadOnlyPreviewBody({ target, className, sessionId }: Props) {
  const content = (() => {
    switch (target.type) {
      case "resource-file":
        return <SessionFilePreview target={target}>
          {(file) => <ReadOnlyPreviewBody target={file} sessionId={sessionId} />}
        </SessionFilePreview>
      case "file":
        return <FilePreview content={target.content} title={target.title} />
      case "markdown":
        return <MarkdownPreview content={target.content} sessionId={sessionId} filePath={target.key} />
      case "image":
        return <ImagePreview src={target.content} />
      case "url":
        return <IframePreview url={target.content} />
      case "download":
        return <DownloadPreview url={target.content} title={target.title} />
      case "html":
        return <HtmlPreview content={target.content} bridgeSessionId={target.bridgeSessionId} revision={target.revision} title={target.title} filePath={target.servePath} fileKey={target.key} />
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
          <LazyPptPreview
            fileUrl={target.content}
            sourceUrl={target.sourceUrl}
            title={target.title}
            fileKey={target.key}
            revision={target.revision}
          />
        )
      case "docx":
        return <LazyDocxPreview src={target.content} />
      case "excel":
        return <LazyExcelPreview src={target.content} title={target.title} />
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
      {/* 重预览器按需下载；外壳保持不动，只有内容区显示局部等待或局部失败提示 */}
      <ChunkErrorBoundary label="预览">
        <Suspense fallback={<PreviewLoading />}>{content}</Suspense>
      </ChunkErrorBoundary>
    </div>
  )
}

export function ReadOnlyPreview(props: Props) {
  if (isHtmlFilePreview(props.target)) {
    return <ManualHtmlPreview target={props.target}>
      {(target) => <ReadOnlyPreviewBody {...props} target={target} />}
    </ManualHtmlPreview>
  }
  return <ReadOnlyPreviewBody {...props} />
}
