import { MarkdownContent, apiFetchText, getBaseUrl, useAuthStore } from "@agent/core"
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import { FileText, Layers } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type { TaskGroupStatus } from "../../task/task-hierarchy"
import { getDisplayNameWithExt, getFileIcon, isFigureImage } from "../right/FileCard"
import { ImageLightbox } from "../right/ImageLightbox"
import { type StepInfo, useShipAttackStore } from "../store"
import { FilePreviewDialog } from "./FilePreviewDialog"

const STATUS_LABELS: Record<TaskGroupStatus, { label: string; className: string }> = {
  done: { label: "已完成", className: "bg-emerald-100 text-emerald-700" },
  in_progress: { label: "进行中", className: "bg-blue-100 text-blue-700" },
  pending: { label: "待执行", className: "bg-gray-100 text-gray-500" },
  failed: { label: "失败", className: "bg-red-100 text-red-700" },
}

function ExplanationContent({ file, sessionId }: { file: { path: string }; sessionId: string }) {
  const { data: content = null, error } = useQuery({
    queryKey: ["session-file", sessionId, file.path],
    queryFn: ({ signal }) =>
      apiFetchText(`/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`, { signal }),
  })

  if (error) {
    return <span className="text-xs text-[hsl(var(--muted-foreground))]">无法加载阶段总结</span>
  }
  if (content == null) {
    return <span className="text-xs text-[hsl(var(--muted-foreground))]">加载中...</span>
  }
  return (
    <MarkdownContent className="prose prose-sm prose-invert max-w-none">{content}</MarkdownContent>
  )
}

interface StageCardProps {
  step: StepInfo
  stepIndex: number
  sessionId: string
}

export function StageCard({ step, stepIndex, sessionId }: StageCardProps) {
  const queryClient = useQueryClient()
  const selectStep = useShipAttackStore((s) => s.selectStep)
  const statusCfg = STATUS_LABELS[step.status]
  const summaryFile = step.files.find((f) => f.fileName === "summary.md")
  const otherFiles = step.files.filter((f) => f.fileName !== "summary.md")
  const figureFiles = otherFiles.filter((f) => isFigureImage(f.fileName))
  const nonFigureFiles = otherFiles.filter((f) => !isFigureImage(f.fileName))

  const [previewFile, setPreviewFile] = useState<{ path: string; fileName: string } | null>(null)
  const [figLightboxOpen, setFigLightboxOpen] = useState(false)

  // Fetch figure blob URLs only when lightbox opens, with separate cache key to avoid
  // interference with right panel's ImageGalleryCard which revokes URLs on unmount
  const imageQueries = useQueries({
    queries: figureFiles.map((file) => ({
      queryKey: ["stage-image", sessionId, file.path] as const,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const apiPath = `/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`
        const res = await fetch(`${getBaseUrl()}${apiPath}`, {
          signal,
          headers: { Authorization: `Bearer ${useAuthStore.getState().token ?? ""}` },
        })
        if (!res.ok) throw new Error("Failed to fetch image")
        const blob = await res.blob()
        return URL.createObjectURL(blob)
      },
      enabled: figLightboxOpen,
    })),
  })

  // Revoke superseded blob URLs in an effect (not during render) to avoid
  // revoking URLs during interrupted concurrent renders.
  // We snapshot current query results into a ref so the effect body is stable.
  const urlMapRef = useRef(new Map<string, string>())
  const latestUrlsRef = useRef<{ key: string; url: string | undefined }[]>([])
  latestUrlsRef.current = imageQueries.map((q, i) => ({
    key: figureFiles[i]?.path ?? String(i),
    url: q.data,
  }))
  const queryDataKey = imageQueries.map((q) => q.data ?? "").join("|")
  // biome-ignore lint/correctness/useExhaustiveDependencies: queryDataKey is the intentional trigger for URL revocation
  useEffect(() => {
    for (const { key, url } of latestUrlsRef.current) {
      const prev = urlMapRef.current.get(key)
      if (prev && url && prev !== url) URL.revokeObjectURL(prev)
      if (url) urlMapRef.current.set(key, url)
    }
  }, [queryDataKey])

  // Cleanup on unmount: revoke all URLs and remove query cache entries
  const figurePathsRef = useRef(figureFiles.map((f) => f.path))
  figurePathsRef.current = figureFiles.map((f) => f.path)
  useEffect(() => {
    const urls = urlMapRef.current
    return () => {
      for (const url of urls.values()) URL.revokeObjectURL(url)
      for (const path of figurePathsRef.current) {
        queryClient.removeQueries({ queryKey: ["stage-image", sessionId, path] })
      }
    }
  }, [queryClient, sessionId])

  const lightboxImages = imageQueries
    .map((q, i) => ({ src: q.data ?? "", alt: figureFiles[i]?.fileName ?? "" }))
    .filter((img) => img.src !== "")

  const handleFigureClick = () => {
    selectStep(stepIndex)
    setFigLightboxOpen(true)
  }

  const handleFileClick = (file: { path: string; fileName: string }) => {
    selectStep(stepIndex)
    setPreviewFile(file)
  }

  return (
    <div className="overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      {/* Header */}
      <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-4 py-3">
        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[hsl(var(--primary))] text-xs font-bold text-[hsl(var(--primary-foreground))]">
          {step.stepNumber}
        </span>
        <span className="flex-1 truncate text-sm font-medium text-[hsl(var(--foreground))]">
          {step.stepTitle}
        </span>
        <span
          className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${statusCfg.className}`}
        >
          {statusCfg.label}
        </span>
      </div>

      {/* Explanation */}
      <div className="border-b border-[hsl(var(--border))] px-4 py-3">
        <h4 className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-[hsl(var(--muted-foreground))]">
          <Layers size={12} />
          阶段总结
        </h4>
        {summaryFile ? (
          <ExplanationContent file={summaryFile} sessionId={sessionId} />
        ) : (
          <span className="text-xs text-[hsl(var(--muted-foreground))]">暂无阶段总结</span>
        )}
      </div>

      {/* File list */}
      <div className="px-4 py-3">
        <h4 className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-[hsl(var(--muted-foreground))]">
          <FileText size={12} />
          关键输出
        </h4>
        {otherFiles.length === 0 ? (
          <span className="text-xs text-[hsl(var(--muted-foreground))]">暂无关键输出</span>
        ) : (
          <div className="flex flex-col gap-1">
            {figureFiles.length > 0 && (
              <button
                type="button"
                onClick={handleFigureClick}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent)/0.5)]"
              >
                <span className="text-[hsl(var(--primary))]">{getFileIcon(figureFiles[0].fileName)}</span>
                <span className="truncate">
                  分析图.png{figureFiles.length > 1 ? ` (${figureFiles.length}张)` : ""}
                </span>
              </button>
            )}
            {nonFigureFiles.map((file) => (
              <button
                type="button"
                key={file.path}
                onClick={() => handleFileClick(file)}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent)/0.5)]"
              >
                <span className="text-[hsl(var(--primary))]">{getFileIcon(file.fileName)}</span>
                <span className="truncate">{getDisplayNameWithExt(file.fileName)}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Figure image lightbox */}
      <ImageLightbox
        open={figLightboxOpen}
        onOpenChange={setFigLightboxOpen}
        images={lightboxImages}
      />

      {/* Non-image file preview */}
      {previewFile && (
        <FilePreviewDialog
          file={previewFile}
          sessionId={sessionId}
          onClose={() => setPreviewFile(null)}
        />
      )}
    </div>
  )
}
