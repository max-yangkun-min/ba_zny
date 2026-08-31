import {
  apiFetchResponse,
  apiFetchText,
  getAuthedUrl,
  resolveTextPreviewType,
} from "@/agent"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { useQuery } from "@tanstack/react-query"
import { Download, ExternalLink, X } from "lucide-react"
import { PptPreview } from "../../preview/PptPreview"
import { ReadOnlyPreview } from "../../preview/ReadOnlyPreview"
import { getDisplayName } from "../right/FileCard"

const IMG_EXTS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "bmp"])
const BINARY_EXTS = new Set(["pdf", "docx", "doc", "xlsx", "xls", "pptx", "ppt", "zip", "tar", "gz"])
const PPT_EXTS = new Set(["pptx", "ppt"])

function getExt(fileName: string): string {
  return fileName.split(".").pop()?.toLowerCase() ?? ""
}

interface FilePreviewDialogProps {
  file: { path: string; fileName: string }
  sessionId: string
  onClose: () => void
}

export function FilePreviewDialog({ file, sessionId, onClose }: FilePreviewDialogProps) {
  const ext = getExt(file.path || file.fileName)
  const isImage = IMG_EXTS.has(ext)
  const isPpt = PPT_EXTS.has(ext)
  const isBinary = (BINARY_EXTS.has(ext) || isImage) && !isPpt
  const previewFileUrl = `/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`
  const downloadFileUrl = getAuthedUrl(previewFileUrl)
  const shouldFetchText = !isBinary && !isPpt

  const handleDownload = async () => {
    const res = await apiFetchResponse(downloadFileUrl)
    const blob = await res.blob()
    const blobUrl = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = blobUrl
    a.download = file.fileName
    a.click()
    URL.revokeObjectURL(blobUrl)
  }

  const handleOpenInNewTab = () => {
    window.open(downloadFileUrl, "_blank")
  }

  const { data: content, isLoading } = useQuery({
    queryKey: ["session-file", sessionId, file.path],
    queryFn: ({ signal }) =>
      apiFetchText(`/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`, { signal }),
    enabled: shouldFetchText,
  })

  const renderContent = () => {
    if (isImage) {
      return <img src={downloadFileUrl} alt={file.fileName} className="max-w-full rounded-lg object-contain" />
    }

    if (isPpt) {
      return (
        <div className="h-full min-h-0">
          <PptPreview
            fileUrl={previewFileUrl}
            sourceUrl={downloadFileUrl}
            title={file.fileName}
            fileKey={file.path}
          />
        </div>
      )
    }

    if (isBinary) {
      return (
        <div className="flex flex-col items-center gap-4 py-8 text-center">
          <span className="text-sm text-[hsl(var(--muted-foreground))]">
            该文件为二进制格式，无法直接预览
          </span>
          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => void handleDownload()}
              className="rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-sm text-[hsl(var(--primary-foreground))] transition-colors hover:opacity-90"
            >
              下载文件
            </button>
            <button
              type="button"
              onClick={handleOpenInNewTab}
              className="rounded-lg border border-[hsl(var(--border))] px-4 py-2 text-sm text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
            >
              新标签页打开
            </button>
          </div>
        </div>
      )
    }

    if (isLoading) {
      return <span className="text-sm text-[hsl(var(--muted-foreground))]">加载中...</span>
    }
    if (content == null) {
      return <span className="text-sm text-[hsl(var(--muted-foreground))]">无法加载文件</span>
    }

    return (
      <ReadOnlyPreview
        target={{
          type: resolveTextPreviewType(file.path || file.fileName),
          content,
          title: file.fileName,
          key: file.path,
        }}
        className="h-[70vh]"
        sessionId={sessionId}
      />
    )
  }

  return (
    <Dialog
      open={true}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        showCloseButton={false}
        className={
          isPpt
            ? "h-[85vh] w-[90vw] max-w-[1200px] gap-0 overflow-hidden p-0"
            : "flex max-h-[85vh] min-w-[60vw] max-w-[90vw] flex-col gap-0 overflow-hidden p-0"
        }
      >
        {/* 按钮固定在弹窗卡片自己的右上角（absolute，锚定 DialogContent 自己的
            fixed 定位盒），不能再用独立 Portal 摆在视口角落——Radix 的模态对话框
            会屏蔽 DialogContent 之外一切元素的指针事件，放在兄弟 Portal 里的按钮
            视觉上在最上层，实际点不到。卡片本身已经占视口 85%~90% 宽高，锚定卡片
            角落和锚定视口角落视觉上差别很小。非 PPT 分支下 DialogContent 自己不
            滚动（overflow-hidden），真正的滚动区域是下面单独的内层 div——这样按钮
            的定位基准（DialogContent）不随内容滚动，不会滚没了。 */}
        <div className="absolute right-4 top-4 z-[60] flex items-center gap-1.5">
          {!isPpt ? (
            <>
              <button
                type="button"
                onClick={handleDownload}
                title="下载文件"
                className="rounded-full bg-black/50 p-2 text-white/80 transition-colors hover:bg-black/70 hover:text-white"
              >
                <Download size={18} />
              </button>
              <button
                type="button"
                onClick={handleOpenInNewTab}
                title="新标签页打开"
                className="rounded-full bg-black/50 p-2 text-white/80 transition-colors hover:bg-black/70 hover:text-white"
              >
                <ExternalLink size={18} />
              </button>
            </>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            className="rounded-full bg-black/50 p-2 text-white/80 transition-colors hover:bg-black/70 hover:text-white"
          >
            <X size={20} />
          </button>
        </div>
        {isPpt ? (
          <>
            <div className="border-b px-6 py-4">
              <DialogTitle className="text-sm font-semibold text-[hsl(var(--foreground))]">
                {getDisplayName(file.fileName)}
              </DialogTitle>
            </div>
            <div className="h-[calc(85vh-57px)]">{renderContent()}</div>
          </>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto p-6">
            <DialogTitle className="mb-4 text-sm font-semibold text-[hsl(var(--foreground))]">
              {getDisplayName(file.fileName)}
            </DialogTitle>
            {renderContent()}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
