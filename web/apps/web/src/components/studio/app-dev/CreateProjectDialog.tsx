import type { AssignableUser } from "@/components/agent-board/api/types"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { FileText, FolderOpen, Info, Loader2, Plus, Upload, X } from "lucide-react"
import { type FormEvent, useMemo } from "react"
import { MemberPicker } from "./MemberPicker"
import { formatProjectUploadSize } from "./project-upload"
import { buildUploadedFileEntries, type UploadedFileEntry } from "./upload-files"

export function CreateProjectDialog({
  projectRequirement,
  assignableUsers,
  currentUserId,
  memberUserIds,
  onMembersChange,
  uploadedFiles,
  uploadError,
  submitError,
  isDragOver,
  isAwaitingUploadSelection,
  isParsingUpload,
  isPending,
  fileInputRef,
  folderInputRef,
  onProjectRequirementChange,
  onStartFileSelection,
  onAddFiles,
  onAddDroppedFiles,
  onRemoveFile,
  onDragOverChange,
  onClose,
  onSubmit,
  onImportClick,
}: {
  projectRequirement: string
  assignableUsers: AssignableUser[]
  currentUserId?: string
  memberUserIds: string[]
  onMembersChange: (next: string[]) => void
  uploadedFiles: File[]
  uploadError: string
  submitError: string
  isDragOver: boolean
  isAwaitingUploadSelection: boolean
  isParsingUpload: boolean
  isPending: boolean
  fileInputRef: React.RefObject<HTMLInputElement | null>
  folderInputRef: React.RefObject<HTMLInputElement | null>
  onProjectRequirementChange: (value: string) => void
  onStartFileSelection: () => void
  onAddFiles: (files: FileList | File[]) => void | Promise<void>
  onAddDroppedFiles: (dataTransfer: DataTransfer) => void | Promise<void>
  onRemoveFile: (index: number) => void
  onDragOverChange: (value: boolean) => void
  onClose: () => void
  onSubmit: () => void
  onImportClick: () => void
}) {
  const isCheckingUpload = isAwaitingUploadSelection || isParsingUpload
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (!isPending && !isCheckingUpload) onSubmit()
  }
  const uploadedEntries = useMemo(() => buildUploadedFileEntries(uploadedFiles), [uploadedFiles])
  const removeUploadedEntry = (entry: UploadedFileEntry) => {
    for (const index of [...entry.indices].sort((a, b) => b - a)) {
      onRemoveFile(index)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent
        showCloseButton={false}
        className="w-full max-w-[760px] gap-0 border-0 bg-transparent p-0 shadow-none"
        // 之前手写的遮罩本来就没接点击外部/Esc 关闭，只能靠显式按钮——填到一半的
        // 项目信息不该被意外关闭丢掉。
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
      >
      <form
        onSubmit={handleSubmit}
        className="relative flex max-h-[calc(100vh-1.5rem)] w-full flex-col overflow-hidden rounded-[12px] bg-card shadow-[var(--swf-shadow-overlay)]"
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute right-4 top-4 z-10 grid h-8 w-8 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground"
          aria-label="关闭"
        >
          <X size={16} />
        </button>
        <div className="min-h-0 overflow-y-auto px-7 pb-5 pt-6">
          <div>
            <DialogTitle className="text-2xl font-semibold tracking-normal text-foreground">新建项目</DialogTitle>
            <p className="mt-2 text-[15px] leading-6 text-muted-foreground">填写信息，系统会建立本地 Git 代码源并初始化卡片。</p>
          </div>

          <div className="mt-5 grid gap-4">
            <label className="grid gap-2">
              <span className="text-sm font-medium text-foreground">项目描述</span>
              <textarea
                value={projectRequirement}
                onChange={(event) => onProjectRequirementChange(event.target.value)}
                placeholder=""
                className="min-h-24 resize-none rounded-[8px] border border-input bg-transparent px-3.5 py-2.5 text-base leading-6 text-foreground outline-none focus:border-primary"
              />
            </label>

            <div className="grid gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-medium text-foreground">协作成员</span>
                <span className="text-sm text-muted-foreground">· 选填，加入的成员都能查看项目</span>
              </div>
              <MemberPicker
                users={assignableUsers}
                value={memberUserIds}
                onChange={onMembersChange}
                currentUserId={currentUserId}
                disabled={isPending}
              />
            </div>

            <div>
              <div className="mb-2 flex items-center gap-1.5">
                <span className="text-sm font-medium text-foreground">项目文件</span>
                <span className="text-sm text-muted-foreground">· 选填</span>
              </div>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(event) => {
                if (event.target.files) void onAddFiles(event.target.files)
                event.target.value = ""
              }}
            />
            <input
              ref={folderInputRef}
              type="file"
              multiple
              // @ts-expect-error -- webkitdirectory is non-standard but supported by Chromium.
              webkitdirectory=""
              className="hidden"
              onChange={(event) => {
                if (event.target.files) void onAddFiles(event.target.files)
                event.target.value = ""
              }}
            />
            <div
              onDragOver={(event) => {
                event.preventDefault()
                onDragOverChange(true)
              }}
              onDragLeave={() => onDragOverChange(false)}
              onDrop={(event) => {
                event.preventDefault()
                onDragOverChange(false)
                void onAddDroppedFiles(event.dataTransfer)
              }}
              className={`flex min-h-[150px] w-full flex-col items-center justify-center rounded-[8px] border border-dashed px-5 py-5 text-center transition-colors ${
                isDragOver ? "border-primary bg-primary/5" : "border-border bg-muted/30 hover:border-primary"
              }`}
            >
              <span className="grid h-10 w-10 place-items-center rounded-[8px] border border-border bg-card text-primary">
                {isParsingUpload ? <Loader2 size={22} className="animate-spin" /> : <Upload size={22} />}
              </span>
              <span className="mt-4 text-base font-semibold text-foreground">
                {isParsingUpload ? "正在解析并检查文件..." : "把文件或整个项目文件夹拖到这里"}
              </span>
              <span className="mt-1 text-sm text-muted-foreground">
                {isParsingUpload ? "正在检查文件数量和单文件大小，完成前暂不能创建项目" : "拖放支持文件与文件夹，也可以从下方选择"}
              </span>
              <div className="mt-4 flex flex-wrap justify-center gap-3">
                <button
                  type="button"
                  disabled={isCheckingUpload || isPending}
                  onClick={() => {
                    onStartFileSelection()
                    fileInputRef.current?.click()
                  }}
                  className="inline-flex h-10 items-center gap-2 rounded-[8px] border border-border bg-card px-4 text-sm font-semibold text-secondary-foreground hover:bg-accent"
                >
                  <FileText size={16} />
                  选择文件
                </button>
                <button
                  type="button"
                  disabled={isCheckingUpload || isPending}
                  onClick={() => {
                    onStartFileSelection()
                    folderInputRef.current?.click()
                  }}
                  className="inline-flex h-10 items-center gap-2 rounded-[8px] border border-border bg-card px-4 text-sm font-semibold text-secondary-foreground hover:bg-accent"
                >
                  <FolderOpen size={16} />
                  选择文件夹
                </button>
              </div>
            </div>

            <div className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
              <Info size={14} />
              <span>文件夹按目录结构整体上传，自动忽略 .git / node_modules · 最多 1000 个文件 · 单文件 ≤ 500 MB</span>
            </div>

            {uploadError ? (
              <div className="rounded-[8px] border border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] px-3 py-2 text-sm text-[hsl(var(--swf-danger))]">
                {uploadError}
              </div>
            ) : null}

            {uploadedEntries.length > 0 ? (
              <div className="mt-3 grid max-h-40 gap-2 overflow-y-auto">
                <div className="rounded-[8px] border border-border bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
                  已选择 {uploadedFiles.length} 个文件 · 合计{" "}
                  {formatProjectUploadSize(
                    uploadedFiles.reduce((sum, file) => sum + file.size, 0),
                  )}
                </div>
                {uploadedEntries.map((entry) => (
                  <div
                    key={entry.key}
                    className="flex min-h-[58px] items-center justify-between gap-3 rounded-[8px] border border-border bg-card px-3 py-2"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <span
                        className={`grid h-9 w-9 shrink-0 place-items-center rounded-[8px] ${
                          entry.type === "folder" ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground"
                        }`}
                      >
                        {entry.type === "folder" ? <FolderOpen size={18} /> : <FileText size={18} />}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-foreground">{entry.name}</div>
                        <div className="mt-0.5 text-xs text-muted-foreground">
                          {entry.type === "folder" ? `保留目录结构 · ${entry.fileCount} 个文件` : "单文件"} ·{" "}
                          {formatProjectUploadSize(entry.size)}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeUploadedEntry(entry)}
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                      aria-label="移除文件"
                    >
                      <X size={16} />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-between border-t border-border bg-card px-7 py-4">
          <button
            type="button"
            onClick={onImportClick}
            className="inline-flex items-center gap-1 text-[11px] text-muted-foreground/60 hover:text-muted-foreground"
          >
            <Upload size={12} />
            通过完整session创建
          </button>
          <div className="flex gap-3">
            <div className="flex min-w-[220px] flex-col items-end justify-center text-right">
              {isAwaitingUploadSelection ? (
                <span className="text-xs text-muted-foreground">等待文件选择确认，完成前暂不能创建</span>
              ) : isParsingUpload ? (
                <span className="text-xs text-muted-foreground">正在解析并检查文件，请稍候</span>
              ) : isPending ? (
                <span className="text-xs text-muted-foreground">正在上传项目文件并初始化智能体，请勿关闭页面</span>
              ) : submitError ? (
                <span className="text-xs font-medium text-[hsl(var(--swf-danger))]">{submitError}，请调整后重试</span>
              ) : null}
            </div>
            <button
              type="button"
              onClick={onClose}
              className="h-10 rounded-[8px] border border-border px-5 text-sm font-medium text-muted-foreground hover:bg-accent"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={isPending || isCheckingUpload}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-[8px] bg-primary px-6 text-sm font-semibold text-primary-foreground hover:bg-[hsl(var(--swf-primary-hover))] disabled:opacity-60"
            >
              {isPending ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
              {isPending ? "正在创建项目..." : submitError ? "重试创建" : "交给智能体创建"}
            </button>
          </div>
        </div>
      </form>
      </DialogContent>
    </Dialog>
  )
}
