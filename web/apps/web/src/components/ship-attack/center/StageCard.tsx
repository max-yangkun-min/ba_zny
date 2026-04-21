import { MarkdownContent, apiFetchText } from "@agent/core"
import { useQuery } from "@tanstack/react-query"
import { ChevronDown, ChevronRight, FileText, Layers } from "lucide-react"
import { useState } from "react"
import type { TaskGroupStatus } from "../../task/task-hierarchy"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../../ui/collapsible"
import { QuoteButton } from "../quote/QuoteButton"
import {
  type FigurePair,
  getDisplayNameWithExt,
  getFileIcon,
  pairFigureExplanation,
} from "../right/FileCard"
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

type FileItem = { path: string; fileName: string }

function FileButton({
  file,
  onClick,
  indent = false,
}: {
  file: FileItem
  onClick: () => void
  indent?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent)/0.5)] ${
        indent ? "pl-6" : ""
      }`}
    >
      <span className="text-[hsl(var(--primary))]">{getFileIcon(file.fileName)}</span>
      <span className="truncate">{getDisplayNameWithExt(file.fileName)}</span>
    </button>
  )
}

function PairGroup({
  pair,
  onFileClick,
}: {
  pair: FigurePair
  onFileClick: (file: FileItem) => void
}) {
  const [open, setOpen] = useState(false)
  const suffix = pair.index > 0 ? ` ${pair.index}` : ""
  const groupLabel = pair.explanation
    ? `分析图${suffix} + 战术分析${suffix}`
    : `分析图${suffix}`

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent)/0.5)]">
        {open ? (
          <ChevronDown size={12} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
        )}
        <span className="truncate">{groupLabel}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <FileButton file={pair.figure} onClick={() => onFileClick(pair.figure)} indent />
        {pair.explanation && (
          <FileButton file={pair.explanation} onClick={() => onFileClick(pair.explanation!)} indent />
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}

const STANDALONE_ORDER = ["summary", "mechanism", "data"]

function standaloneOrderKey(fileName: string): number {
  const stem = fileName.split(".")[0].replace(/\d+$/, "").replace(/[_-]$/, "")
  const idx = STANDALONE_ORDER.indexOf(stem)
  return idx >= 0 ? idx : STANDALONE_ORDER.length
}

export function StageCard({ step, stepIndex, sessionId }: StageCardProps) {
  const selectStep = useShipAttackStore((s) => s.selectStep)
  const statusCfg = STATUS_LABELS[step.status]
  const summaryFile = step.files.find((f) => f.fileName === "summary.md")
  const { pairs, unpaired, others } = pairFigureExplanation(step.files)
  const standalone = [...others, ...unpaired].sort(
    (a, b) => standaloneOrderKey(a.fileName) - standaloneOrderKey(b.fileName),
  )

  const [previewFile, setPreviewFile] = useState<FileItem | null>(null)

  const handleFileClick = (file: FileItem) => {
    selectStep(stepIndex)
    setPreviewFile(file)
  }

  const hasKeyOutputs = pairs.length > 0 || standalone.length > 0
  const keyOutputFiles = [
    ...standalone,
    ...pairs.flatMap((pair) => (pair.explanation ? [pair.figure, pair.explanation] : [pair.figure])),
  ]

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
        <QuoteButton
          stepNumber={step.stepNumber}
          cardTitle={step.stepTitle}
          section="whole_card"
          summaryFilePath={summaryFile?.path}
        />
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
        <div className="mb-2 flex items-center justify-between gap-2">
          <h4 className="flex items-center gap-1.5 text-xs font-semibold text-[hsl(var(--muted-foreground))]">
            <FileText size={12} />
            关键输出
          </h4>
          {hasKeyOutputs && (
            <QuoteButton
              stepNumber={step.stepNumber}
              cardTitle={step.stepTitle}
              section="key_outputs"
              files={keyOutputFiles}
            />
          )}
        </div>
        {!hasKeyOutputs ? (
          <span className="text-xs text-[hsl(var(--muted-foreground))]">暂无关键输出</span>
        ) : (
          <div className="flex flex-col gap-1">
            {standalone.map((file) => (
              <FileButton
                key={file.path}
                file={file}
                onClick={() => handleFileClick(file)}
              />
            ))}
            {pairs.map((pair) => (
              <PairGroup
                key={pair.figure.path}
                pair={pair}
                onFileClick={handleFileClick}
              />
            ))}
          </div>
        )}
      </div>

      {/* File preview dialog (works for all file types, including png) */}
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
