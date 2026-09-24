import { AlertCircle, Check, FileCode, FileJson, FileText, Loader2, RotateCcw, Save } from "lucide-react"
import { TextEditor, type TextEditorToolbarState } from "../editor/TextEditor"

interface SolutionTextEditorProps {
  sessionId: string
  defaultFilePath?: string
}

function FileTypeBadge({ filePath }: { filePath: string }) {
  const fileName = filePath.split("/").pop() || filePath
  const ext = fileName.includes(".") ? fileName.split(".").pop()?.toLowerCase() : ""
  const Icon = ext === "json" ? FileJson : ext === "md" || ext === "markdown" ? FileText : FileCode
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <Icon size={13} className="shrink-0 text-muted-foreground/70" />
      <span className="truncate text-xs font-medium text-muted-foreground">
        {fileName}
      </span>
    </div>
  )
}

function SaveStatusPill({
  status,
  isDirty,
  errorMessage,
}: {
  status: "idle" | "saving" | "saved" | "error"
  isDirty: boolean
  errorMessage?: string | null
}) {
  // 状态语义：saving > error > saved > dirty > clean
  if (status === "saving") {
    return (
      <span className="inline-flex animate-pulse items-baseline gap-1.5 rounded-full border border-sky-300/60 bg-sky-100/60 px-2 py-0.5 text-[11px] font-medium text-sky-700">
        <Loader2 size={10} className="translate-y-[1px] animate-spin" />
        正在保存
      </span>
    )
  }

  if (status === "error") {
    return (
      <span
        title={errorMessage ?? undefined}
        className="inline-flex animate-in fade-in slide-in-from-left-1 items-baseline gap-1.5 rounded-full border border-rose-300/60 bg-rose-100/60 px-2 py-0.5 text-[11px] font-medium text-rose-700"
      >
        <AlertCircle size={10} strokeWidth={2.5} className="translate-y-[1px]" />
        保存失败
      </span>
    )
  }

  if (status === "saved") {
    return (
      <span className="inline-flex animate-in fade-in slide-in-from-left-1 items-baseline gap-1.5 rounded-full border border-emerald-300/50 bg-emerald-100/50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
        <Check size={10} strokeWidth={3} className="translate-y-[1px]" />
        已保存
      </span>
    )
  }

  if (isDirty) {
    return (
      <span className="inline-flex items-baseline gap-1.5 text-[11px] font-medium text-emerald-500">
        <span className="inline-block h-1.5 w-1.5 translate-y-[1px] rounded-full bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.6)]" />
        未保存
      </span>
    )
  }

  return (
    <span className="inline-flex items-baseline gap-1 px-1 text-[11px] text-muted-foreground/60">
      同步
    </span>
  )
}

function SolutionEditorToolbar({ file, saveStatus, saveError, save, revert }: TextEditorToolbarState) {
  return (
    <div className="relative flex items-center justify-between border-b border-border/60 bg-gradient-to-b from-muted/40 to-muted/20 px-4 py-2 backdrop-blur-sm">
      <div className="flex min-w-0 items-center gap-2">
        <FileTypeBadge filePath={file.path} />
        <SaveStatusPill
          status={saveStatus}
          isDirty={file.isDirty}
          errorMessage={saveError}
        />
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <kbd className="hidden items-center gap-0.5 rounded border border-border/60 bg-background/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground sm:inline-flex">
          <span>{typeof navigator !== "undefined" && /Mac/i.test(navigator.platform) ? "⌘" : "Ctrl"}</span>
          <span>+</span>
          <span>S</span>
        </kbd>
        <button
          type="button"
          onClick={save}
          disabled={!file.isDirty || saveStatus === "saving"}
          className="group/save inline-flex items-center gap-1.5 rounded-lg bg-sky-200 px-3 py-1.5 text-xs font-medium text-slate-700 shadow-sm transition-all duration-200 ease-out hover:-translate-y-px hover:bg-sky-300 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/60 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:translate-y-0 disabled:bg-sky-200/40 disabled:text-slate-400 disabled:shadow-none disabled:hover:bg-sky-200/40"
        >
          {saveStatus === "saving" ? (
            <Loader2 size={13} className="animate-spin" />
          ) : (
            <Save
              size={13}
              className="transition-transform duration-200 group-hover/save:scale-110"
            />
          )}
          <span>{saveStatus === "saving" ? "保存中" : "保存"}</span>
        </button>
        <button
          type="button"
          onClick={revert}
          disabled={!file.isDirty}
          title="放弃本次编辑，恢复到已保存版本"
          className="group/revert inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-background/40 px-3 py-1.5 text-xs font-medium text-muted-foreground transition-all duration-200 ease-out hover:-translate-y-px hover:border-rose-300 hover:bg-rose-50 hover:text-rose-600 hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-300/60 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:translate-y-0 disabled:border-border/40 disabled:bg-transparent disabled:text-muted-foreground/40 disabled:shadow-none disabled:hover:border-border/40 disabled:hover:bg-transparent disabled:hover:text-muted-foreground/40"
        >
          <RotateCcw
            size={12}
            className="transition-transform duration-300 group-hover/revert:-rotate-180"
          />
          <span>取消编辑</span>
        </button>
      </div>
    </div>
  )
}

const SOLUTION_DIRTY_MARK = (
  <span
    className="shrink-0 h-1.5 w-1.5 rounded-full bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.6)]"
    aria-label="未保存"
  />
)

/** 方案编辑器的文本编辑：与技能编辑器共用 TextEditor，只换工具栏（保存状态、放弃编辑）与未保存标记。 */
export function SolutionTextEditor({ sessionId, defaultFilePath }: SolutionTextEditorProps) {
  return (
    <TextEditor
      sessionId={sessionId}
      defaultFilePath={defaultFilePath}
      dirtyMark={SOLUTION_DIRTY_MARK}
      renderToolbar={(state) => <SolutionEditorToolbar {...state} />}
    />
  )
}
