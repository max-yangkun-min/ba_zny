import { MarkdownContent, apiFetchText } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { ChevronRight, FileText } from "lucide-react"
import type { ReactNode } from "react"
import { useState } from "react"
import { FilePreviewDialog } from "../center/FilePreviewDialog"
import { ConclusionQuoteButton, FileQuoteButton } from "../quote/QuoteButton"
import {
  type FigurePair,
  getDisplayNameWithExt,
  getFileIcon,
  pairFigureExplanation,
} from "../right/FileCard"
import { type StepInfo, useShipAttackStore } from "../store"

interface Props {
  step: StepInfo
  stepIndex: number
  sessionId: string
}

type FileItem = { path: string; fileName: string }

const STANDALONE_ORDER = ["summary", "mechanism", "data"]

function standaloneOrderKey(fileName: string): number {
  const stem = fileName.split(".")[0].replace(/\d+$/, "").replace(/[_-]$/, "")
  const idx = STANDALONE_ORDER.indexOf(stem)
  return idx >= 0 ? idx : STANDALONE_ORDER.length
}

function ExplanationContent({ file, sessionId }: { file: FileItem; sessionId: string }) {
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
    <MarkdownContent sessionId={sessionId} baseFilePath={file.path} className="prose prose-sm prose-invert max-w-none">
      {content}
    </MarkdownContent>
  )
}

function FileChip({
  file,
  onClick,
  quoteButton,
}: {
  file: FileItem
  onClick: () => void
  /** v2 PR6：R4.4 要求每个文件旁独立引用按钮 */
  quoteButton?: ReactNode
}) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--background))] pr-1 transition-colors hover:border-[hsl(var(--ring)/0.5)]">
      <button
        type="button"
        onClick={onClick}
        className="inline-flex items-center gap-1.5 px-3 py-1 text-[11px] text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"
      >
        <span className="text-[hsl(var(--primary))]">{getFileIcon(file.fileName)}</span>
        <span className="max-w-[12rem] truncate">{getDisplayNameWithExt(file.fileName)}</span>
      </button>
      {quoteButton}
    </span>
  )
}

function PairChip({
  pair,
  onClick,
  figureQuoteButton,
  explanationQuoteButton,
}: {
  pair: FigurePair
  onClick: () => void
  /** figure 文件的引用按钮 */
  figureQuoteButton?: ReactNode
  /** explanation 文件的引用按钮；pair.explanation 存在时传入，与三栏视图
   *  PairGroup 展开后每文件一个按钮的行为对齐（PR #564 codex review P2） */
  explanationQuoteButton?: ReactNode
}) {
  const suffix = pair.index > 0 ? ` ${pair.index}` : ""
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.35)] pr-1">
      <button
        type="button"
        onClick={onClick}
        className="inline-flex items-center gap-1.5 px-3 py-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
      >
        <ChevronRight size={11} />
        <span className="max-w-[14rem] truncate">分析图 + 战术分析{suffix}</span>
      </button>
      {figureQuoteButton}
      {explanationQuoteButton}
    </span>
  )
}

/**
 * 全屏模式下的阶段总结 + 关键输出组合。
 * 纵向布局：上方完整 markdown（默认展开），下方一行文件 chip。
 * 关键文件数量远少于 markdown 内容量 → 并排会让右侧长期空白，
 * 所以这里改成上下堆叠。
 */
export function FullscreenStageCard({ step, stepIndex, sessionId }: Props) {
  const selectStep = useShipAttackStore((s) => s.selectStep)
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

  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-4">
        {/* v2 PR6：R4.2 / R4.3 摘要区"引用结论"按钮；只有当存在 summary 时显示 */}
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-[hsl(var(--foreground))]">阶段总结</span>
          {summaryFile && (
          <ConclusionQuoteButton
            stepNumber={step.stepNumber}
            stageId={step.stageId}
            cardTitle={step.stepTitle}
            summaryFilePath={summaryFile.path}
            hidden={step.status === "in_progress"}
          />
        )}
        </div>
        {summaryFile ? (
          <ExplanationContent file={summaryFile} sessionId={sessionId} />
        ) : (
          <span className="text-xs text-[hsl(var(--muted-foreground))]">暂无阶段总结</span>
        )}
      </div>

      {/* v2 PR6：R4.4 / R4.5 每个文件独立引用按钮，移除原区域级批量引用 */}
      <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-4">
        <span className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-[hsl(var(--foreground))]">
          <FileText size={12} />
          关键输出
        </span>
        {!hasKeyOutputs ? (
          <span className="text-xs text-[hsl(var(--muted-foreground))]">暂无关键输出</span>
        ) : (
          <div className="flex flex-wrap gap-2">
            {standalone.map((file) => (
              <FileChip
                key={file.path}
                file={file}
                onClick={() => handleFileClick(file)}
                quoteButton={
                  <FileQuoteButton
                    stepNumber={step.stepNumber}
                    stageId={step.stageId}
                    cardTitle={step.stepTitle}
                    filePath={file.path}
                    fileName={file.fileName}
                    hidden={step.status === "in_progress"}
                  />
                }
              />
            ))}
            {pairs.map((pair) => (
              <PairChip
                key={pair.figure.path}
                pair={pair}
                onClick={() => handleFileClick(pair.figure)}
                figureQuoteButton={
                  <FileQuoteButton
                    stepNumber={step.stepNumber}
                    stageId={step.stageId}
                    cardTitle={step.stepTitle}
                    filePath={pair.figure.path}
                    fileName={pair.figure.fileName}
                    hidden={step.status === "in_progress"}
                  />
                }
                explanationQuoteButton={
                  pair.explanation ? (
                    <FileQuoteButton
                      stepNumber={step.stepNumber}
                      stageId={step.stageId}
                      cardTitle={step.stepTitle}
                      filePath={pair.explanation.path}
                      fileName={pair.explanation.fileName}
                      hidden={step.status === "in_progress"}
                    />
                  ) : undefined
                }
              />
            ))}
          </div>
        )}
      </div>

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
