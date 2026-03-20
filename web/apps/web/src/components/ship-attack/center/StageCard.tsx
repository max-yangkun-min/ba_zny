import { apiFetchText, useSessionStore } from "@agent/core"
import { FileText, Layers } from "lucide-react"
import { useEffect, useState } from "react"
import { Streamdown } from "streamdown"
import type { TaskGroupStatus } from "../../task/task-hierarchy"
import type { StepInfo } from "../store"
import { getFileIcon } from "../right/FileCard"

const STATUS_LABELS: Record<TaskGroupStatus, { label: string; className: string }> = {
  done: { label: "已完成", className: "bg-emerald-100 text-emerald-700" },
  in_progress: { label: "进行中", className: "bg-blue-100 text-blue-700" },
  pending: { label: "待执行", className: "bg-gray-100 text-gray-500" },
  failed: { label: "失败", className: "bg-red-100 text-red-700" },
}

function ExplanationContent({ file, sessionId }: { file: { path: string }; sessionId: string }) {
  const [content, setContent] = useState<string | null>(null)
  const [error, setError] = useState(false)

  useEffect(() => {
    setContent(null)
    setError(false)
    let cancelled = false
    apiFetchText(`/api/sessions/${sessionId}/files/${encodeURIComponent(file.path)}`)
      .then((text) => {
        if (!cancelled) setContent(text)
      })
      .catch(() => {
        if (!cancelled) setError(true)
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, file.path])

  if (error) {
    return <span className="text-xs text-[hsl(var(--muted-foreground))]">无法加载阶段总结</span>
  }
  if (content == null) {
    return <span className="text-xs text-[hsl(var(--muted-foreground))]">加载中...</span>
  }
  return <Streamdown className="prose prose-sm prose-invert max-w-none">{content}</Streamdown>
}

interface StageCardProps {
  step: StepInfo
  sessionId: string
}

export function StageCard({ step, sessionId }: StageCardProps) {
  const statusCfg = STATUS_LABELS[step.status]
  const explanationFile = step.files.find((f) => f.fileName === "explanation.md")
  const otherFiles = step.files.filter((f) => f.fileName !== "explanation.md")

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
        <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${statusCfg.className}`}>
          {statusCfg.label}
        </span>
      </div>

      {/* Explanation */}
      <div className="border-b border-[hsl(var(--border))] px-4 py-3">
        <h4 className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-[hsl(var(--muted-foreground))]">
          <Layers size={12} />
          阶段总结
        </h4>
        {explanationFile ? (
          <ExplanationContent file={explanationFile} sessionId={sessionId} />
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
            {otherFiles.map((file) => (
              <div
                key={file.path}
                className="flex items-center gap-2 rounded-md px-2 py-1 text-xs text-[hsl(var(--foreground))]"
              >
                <span className="text-[hsl(var(--primary))]">{getFileIcon(file.fileName)}</span>
                <span className="truncate font-mono">{file.fileName}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
