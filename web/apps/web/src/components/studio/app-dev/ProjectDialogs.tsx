import { fetchProjectSessions } from "@/components/agent-board/api/projects"
import { eliteDesignStudioPath, isEliteDesignSession } from "@/lib/design-sessions"
import { type FactoryProject, projectSlug } from "@/lib/factory-projects"
import { queryKeys } from "@/lib/query-keys"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@blade-hq/ui/components/collapsible"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { useQuery } from "@tanstack/react-query"
import { ArrowUpRight, ChevronRight, Download, Loader2, MessageSquare, Pencil, Trash2, X } from "lucide-react"
import { type FormEvent, type ReactNode, useState } from "react"
import { ExportProjectDialog } from "./ProjectImportExport"

export function EditProjectDialog({
  projectName,
  projectDescription,
  isPending,
  onNameChange,
  onDescriptionChange,
  onClose,
  onSubmit,
}: {
  projectName: string
  projectDescription: string
  isPending: boolean
  onNameChange: (value: string) => void
  onDescriptionChange: (value: string) => void
  onClose: () => void
  onSubmit: () => void
}) {
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (!projectName.trim() || isPending) return
    onSubmit()
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent
        showCloseButton={false}
        className="w-full max-w-[560px] p-8"
        // 之前手写的遮罩本来就没接点击外部/Esc 关闭，只能靠显式按钮——填到一半的
        // 项目信息不该被意外关闭丢掉。
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
      >
      <form onSubmit={handleSubmit}>
        <button
          type="button"
          onClick={onClose}
          className="absolute right-5 top-5 grid h-9 w-9 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground"
          aria-label="关闭"
        >
          <X size={18} />
        </button>
        <DialogTitle className="text-2xl font-semibold tracking-normal text-foreground">重命名项目</DialogTitle>

        <div className="mt-7 grid gap-5">
          <label className="grid gap-2.5">
            <span className="text-base font-medium text-foreground">项目名称</span>
            <input
              value={projectName}
              onChange={(event) => onNameChange(event.target.value)}
              className="min-h-12 rounded-[8px] border border-input bg-transparent px-4 text-base text-foreground outline-none focus:border-primary"
            />
          </label>
          <label className="grid gap-2.5">
            <span className="text-base font-medium text-foreground">项目描述</span>
            <textarea
              value={projectDescription}
              onChange={(event) => onDescriptionChange(event.target.value)}
              className="min-h-28 resize-none rounded-[8px] border border-input bg-transparent px-4 py-3 text-base leading-7 text-foreground outline-none focus:border-primary"
            />
          </label>
        </div>

        <div className="mt-7 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="h-11 rounded-[8px] border border-border px-5 text-base font-medium text-muted-foreground hover:bg-accent"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={!projectName.trim() || isPending}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-[8px] bg-primary px-6 text-base font-semibold text-primary-foreground hover:bg-[hsl(var(--swf-primary-hover))] disabled:opacity-60"
          >
            {isPending ? <Loader2 size={18} className="animate-spin" /> : <Pencil size={18} />}
            保存
          </button>
        </div>
      </form>
      </DialogContent>
    </Dialog>
  )
}

export function DeleteProjectDialog({
  project,
  isPending,
  onClose,
  onConfirm,
}: {
  project: FactoryProject
  isPending: boolean
  onClose: () => void
  onConfirm: () => void
}) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent showCloseButton={false} className="w-full max-w-[500px] p-8">
        <button
          type="button"
          onClick={onClose}
          className="absolute right-5 top-5 grid h-9 w-9 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground"
          aria-label="关闭"
        >
          <X size={18} />
        </button>
        <DialogTitle className="text-2xl font-semibold tracking-normal text-foreground">删除项目</DialogTitle>
        <p className="mt-4 text-base leading-7 text-muted-foreground">
          删除后会移除「{project.name}」的项目记录、会话和看板任务。
          工作目录中的文件会原样保留。
        </p>
        <div className="mt-5 rounded-[12px] border border-[hsl(var(--swf-success)/0.3)] bg-[hsl(var(--swf-success-soft))] p-4 text-sm leading-6 text-[hsl(var(--swf-success))]">
          保留工作目录：<span className="font-mono">{project.workspace_path}</span>
        </div>

        <div className="mt-7 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="h-11 rounded-[8px] border border-border px-5 text-base font-medium text-muted-foreground hover:bg-accent"
          >
            取消
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={onConfirm}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-[8px] bg-[hsl(var(--swf-danger))] px-6 text-base font-semibold text-[hsl(var(--swf-on-semantic))] transition-colors duration-[120ms] ease-out hover:bg-[hsl(var(--swf-danger)/0.85)] disabled:opacity-60"
          >
            {isPending ? <Loader2 size={18} className="animate-spin" /> : <Trash2 size={18} />}
            删除项目
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function ProjectInfoDialog({ project, onClose }: { project: FactoryProject; onClose: () => void }) {
  const [exporting, setExporting] = useState(false)

  const sessionsQuery = useQuery({
    queryKey: queryKeys.agentBoard.projectSessions(project.id),
    queryFn: () => fetchProjectSessions(project.id),
  })

  const sessions = sessionsQuery.data ?? []
  const boardSessions = sessions.filter((s) => s.session_type === "agent_board_task")
  const otherSessions = sessions.filter((s) => s.session_type !== "agent_board_task")

  // 专业设计任务直接开工作台。走项目聊天页会先开一个中间标签页，再被项目页
  // 二次弹到工作台，一次点击留下两个标签。
  const openSession = (session: { session_id: string; solution_id?: string | null }) => {
    const target = isEliteDesignSession(session)
      ? eliteDesignStudioPath(session.session_id, project.id)
      : `/p/${project.id}/chat/${session.session_id}`
    window.open(target, "_blank")
  }

  return (
    <>
      <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
        <DialogContent showCloseButton={false} className="max-h-[80vh] w-full max-w-lg overflow-y-auto">
          <button
            type="button"
            onClick={onClose}
            className="absolute right-4 top-4 grid h-8 w-8 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground"
            aria-label="关闭"
          >
            <X size={16} />
          </button>

          <DialogTitle className="text-lg font-semibold text-foreground">{project.name}</DialogTitle>
          {project.description ? (
            <p className="mt-1 text-sm text-muted-foreground">{project.description}</p>
          ) : null}

          <div className="mt-5 space-y-3 text-sm">
            <InfoRow label="工作目录" value={project.workspace_path} />
            <InfoRow label="状态" value={project.status === "running" ? "运行中" : project.status === "pending" ? "待启动" : "已停止"} />
            <InfoRow label="创建时间" value={new Date(project.created_at).toLocaleString("zh-CN")} />
            <InfoRow label="更新时间" value={new Date(project.updated_at).toLocaleString("zh-CN")} />

            <InfoRow label="项目标识" value={projectSlug(project)} />
          </div>

          {/* 会话列表 */}
          {sessionsQuery.isLoading ? (
            <div className="mt-5 flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 size={12} className="animate-spin" />
              加载会话...
            </div>
          ) : sessions.length > 0 ? (
            <div className="mt-5 space-y-2">
              {otherSessions.length > 0 ? (
                <CollapsibleSessionGroup title={`对话会话 (${otherSessions.length})`}>
                  {otherSessions.map((s) => (
                    <SessionLink
                      key={s.id}
                      label={s.label || s.session_id.slice(0, 8)}
                      time={s.created_at}
                      onClick={() => openSession(s)}
                    />
                  ))}
                </CollapsibleSessionGroup>
              ) : null}
              {boardSessions.length > 0 ? (
                <CollapsibleSessionGroup title={`看板会话 (${boardSessions.length})`}>
                  {boardSessions.map((s) => (
                    <SessionLink
                      key={s.id}
                      label={s.label || s.session_id.slice(0, 8)}
                      time={s.created_at}
                      onClick={() => openSession(s)}
                    />
                  ))}
                </CollapsibleSessionGroup>
              ) : null}
            </div>
          ) : null}

          {/* 导出完整项目 */}
          <div className="mt-5 flex justify-end border-t border-border pt-3">
            <button
              type="button"
              onClick={() => setExporting(true)}
              className="inline-flex items-center gap-1 text-[11px] text-muted-foreground/60 transition hover:text-muted-foreground"
            >
              <Download size={12} />
              导出完整项目
            </button>
          </div>
        </DialogContent>
      </Dialog>

      {exporting ? (
        <ExportProjectDialog project={project} onClose={() => setExporting(false)} />
      ) : null}
    </>
  )
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start gap-3">
      <span className="w-20 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 break-all text-foreground">{value}</span>
    </div>
  )
}

function CollapsibleSessionGroup({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-[8px] border border-border">
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center gap-1.5 px-3 py-2 text-xs font-medium text-muted-foreground transition hover:text-foreground"
        >
          <ChevronRight size={14} className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
          {title}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t border-border px-1 py-1">{children}</CollapsibleContent>
    </Collapsible>
  )
}

function SessionLink({ label, time, onClick }: { label: string; time: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-sm transition hover:bg-accent"
    >
      <MessageSquare size={14} className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate text-foreground">{label}</span>
      <span className="shrink-0 text-[11px] text-muted-foreground">{new Date(time).toLocaleDateString("zh-CN")}</span>
      <ArrowUpRight size={12} className="shrink-0 text-muted-foreground/50" />
    </button>
  )
}
