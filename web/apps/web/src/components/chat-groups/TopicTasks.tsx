import { chatGroupsApi, useAuthStore } from "@/agent"
import { BladeApiError } from "@blade-hq/agent-client"
import type {
  ChatGroupRole,
  ChatGroupTask,
  CreateChatGroupTask,
  UpdateChatGroupTask,
} from "@blade-hq/agent-client/internal"
import { Button } from "@blade-hq/ui/composites/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@blade-hq/ui/composites/dialog"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ClipboardList, Loader2, Pencil, Plus, Trash2 } from "lucide-react"
import { useState, type FormEvent } from "react"
import { toast } from "sonner"
import { Link } from "wouter"
import {
  memberName,
  sortTopicTasks,
  taskStatusName,
  topicButtonClass,
  topicInputClass,
  topicMembersKey,
  topicTasksKey,
} from "./topic-utils"

export function TopicTasks({ groupId, memberRole }: { groupId: string; memberRole: ChatGroupRole }) {
  const queryClient = useQueryClient()
  const tasks = useQuery({
    queryKey: topicTasksKey(groupId),
    refetchOnWindowFocus: true,
    queryFn: () => chatGroupsApi.listTasks(groupId),
  })
  const [editing, setEditing] = useState<ChatGroupTask | "new" | null>(null)
  const [deleting, setDeleting] = useState<ChatGroupTask | null>(null)
  const canEdit = memberRole === "owner" || memberRole === "editor"
  const change = useMutation({
    mutationFn: async ({ task, remove }: { task: ChatGroupTask; remove?: boolean }): Promise<unknown> =>
      remove
        ? chatGroupsApi.deleteTask(groupId, task.id)
        : chatGroupsApi.updateTask(groupId, task.id, { status: task.status === "done" ? "todo" : "done" }),
    onSuccess: async () => {
      setDeleting(null)
      await queryClient.invalidateQueries({ queryKey: topicTasksKey(groupId) })
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "任务更新失败，请重试"),
  })
  return (
    <section className="space-y-4" aria-label="主题任务">
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <ClipboardList size={18} />
          任务
          {tasks.data?.length ? (
            <span className="text-sm font-normal text-muted-foreground">
              {tasks.data.filter((task) => task.status !== "done").length} 项未完成
            </span>
          ) : null}
        </h2>
        {canEdit ? (
          <Button className={topicButtonClass} onClick={() => setEditing("new")}>
            <Plus size={15} />
            添加任务
          </Button>
        ) : null}
      </div>
      {tasks.isPending ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 size={16} className="animate-spin" />
          加载任务中…
        </p>
      ) : tasks.isError ? (
        <div role="alert" className="space-y-2">
          <p className="text-sm">任务加载失败</p>
          <Button className={topicButtonClass} onClick={() => void tasks.refetch()}>
            重试
          </Button>
        </div>
      ) : tasks.data.length ? (
        <ul className="divide-y divide-border rounded-xl border border-border bg-card">
          {sortTopicTasks(tasks.data).map((task) => {
            const pending = change.isPending && change.variables.task.id === task.id
            return (
              <li key={task.id} className="flex items-start gap-3 p-4">
                <div className="mt-1 grid size-5 shrink-0 place-items-center">
                  {pending ? (
                    <Loader2 size={16} className="animate-spin" aria-label="更新任务中" />
                  ) : (
                    <input
                      type="checkbox"
                      checked={task.status === "done"}
                      disabled={!canEdit || change.isPending}
                      aria-label={`${task.status === "done" ? "取消完成" : "完成"}任务 ${task.title}`}
                      onChange={() => change.mutate({ task })}
                      className="size-4 accent-primary"
                    />
                  )}
                </div>
                <div className="min-w-0 flex-1 space-y-1.5">
                  <p
                    className={`break-words text-sm font-medium ${task.status === "done" ? "text-muted-foreground line-through" : ""}`}
                  >
                    {task.title}
                  </p>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    <span>#{task.number}</span>
                    <span aria-hidden="true">·</span>
                    <span className="inline-flex items-center gap-1">
                      <span className="grid size-5 place-items-center rounded-full bg-muted text-[11px]">
                        {(task.owner_display_name || "?").slice(0, 1)}
                      </span>
                      {task.owner_display_name}
                      {task.owner_left ? "（已离开）" : ""}
                    </span>
                    {task.due_date ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>截止 {task.due_date}</span>
                      </>
                    ) : null}
                  </div>
                  {task.description ? (
                    <p className="whitespace-pre-wrap break-words text-xs text-secondary-foreground">
                      {task.description}
                    </p>
                  ) : null}
                  {task.agent_started ? (
                    task.can_open_session && task.session_id ? (
                      <Link
                        href={`/chat/${task.session_id}`}
                        className="inline-block text-xs text-[hsl(var(--swf-link-text))] hover:underline"
                      >
                        查看我的助手对话
                      </Link>
                    ) : (
                      <p className="text-xs text-muted-foreground">助手已开始处理</p>
                    )
                  ) : null}
                </div>
                <div className="flex shrink-0 flex-col items-end gap-2">
                  <span className="text-xs text-muted-foreground">{taskStatusName[task.status]}</span>
                  {canEdit ? (
                    <div className="flex gap-1">
                      <Button
                        aria-label={`编辑任务 ${task.title}`}
                        title="编辑任务"
                        disabled={change.isPending}
                        onClick={() => setEditing(task)}
                        className="rounded p-1.5 text-muted-foreground hover:bg-accent"
                      >
                        <Pencil size={14} />
                      </Button>
                      <Button
                        aria-label={`删除任务 ${task.title}`}
                        title="删除任务"
                        disabled={change.isPending}
                        onClick={() => setDeleting(task)}
                        className="rounded p-1.5 text-muted-foreground hover:bg-accent"
                      >
                        <Trash2 size={14} />
                      </Button>
                    </div>
                  ) : null}
                </div>
              </li>
            )
          })}
        </ul>
      ) : (
        <div className="rounded-xl border border-dashed border-border p-8 text-center">
          <ClipboardList className="mx-auto mb-3 text-muted-foreground" size={24} />
          <p className="text-sm text-muted-foreground">还没有任务</p>
          {canEdit ? <p className="mt-1 text-xs text-muted-foreground">添加大家一起推进的工作</p> : null}
        </div>
      )}
      {canEdit && editing ? (
        <TopicTaskDialog
          key={editing === "new" ? "new" : editing.id}
          groupId={groupId}
          task={editing === "new" ? undefined : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
      <Dialog
        open={Boolean(deleting)}
        onOpenChange={(open) => {
          if (!open && !change.isPending) setDeleting(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>删除任务？</DialogTitle>
            <DialogDescription>“{deleting?.title}”将从主题任务列表中删除。</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              className={topicButtonClass}
              disabled={change.isPending}
              onClick={() => setDeleting(null)}
            >
              取消
            </Button>
            <Button
              className={`${topicButtonClass} text-destructive`}
              disabled={change.isPending}
              onClick={() => deleting && change.mutate({ task: deleting, remove: true })}
            >
              {change.isPending ? "删除中…" : "删除任务"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}

export function TopicTaskDialog({
  groupId,
  task,
  onClose,
}: { groupId: string; task?: ChatGroupTask; onClose: () => void }) {
  const userId = useAuthStore((state) => state.user?.id)
  const queryClient = useQueryClient()
  const members = useQuery({
    queryKey: topicMembersKey(groupId),
    refetchOnWindowFocus: true,
    queryFn: () => chatGroupsApi.listMembers(groupId),
  })
  const [title, setTitle] = useState(task?.title ?? "")
  const [description, setDescription] = useState(task?.description ?? "")
  const [owner, setOwner] = useState(task?.owner_left ? "" : (task?.owner_user_id ?? userId ?? ""))
  const [dueDate, setDueDate] = useState(task?.due_date ?? "")
  const [status, setStatus] = useState<ChatGroupTask["status"]>(task?.status ?? "todo")
  const [startAgent, setStartAgent] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: () => {
      const payload: CreateChatGroupTask = {
        title: title.trim(),
        description: description.trim(),
        owner_user_id: owner,
        due_date: dueDate || null,
      }
      return task
        ? chatGroupsApi.updateTask(groupId, task.id, { ...payload, status } as UpdateChatGroupTask)
        : chatGroupsApi.createTask(groupId, { ...payload, start_agent: startAgent })
    },
    onSuccess: () => onClose(),
    onError: (cause) => {
      if (!task && startAgent && cause instanceof BladeApiError && cause.status === 502) {
        toast.error("任务已添加，但助手没能开始，请稍后在对话里手动处理")
        onClose()
      } else setError(cause instanceof Error ? cause.message : "保存失败，请重试")
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
      await queryClient.invalidateQueries({ queryKey: ["sessions"] })
    },
  })
  function submit(event: FormEvent) {
    event.preventDefault()
    if (save.isPending || !title.trim() || !members.data?.some((member) => member.user_id === owner)) return
    setError(null)
    save.mutate()
  }
  function setQuickDate(value: string) {
    if (!value) return
    const date = new Date()
    const daysToSunday = (7 - date.getDay()) % 7
    date.setDate(date.getDate() + (value === "tomorrow" ? 1 : daysToSunday + (value === "next-week" ? 7 : 0)))
    setDueDate(
      `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`,
    )
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) onClose()
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{task ? "编辑任务" : "添加任务"}</DialogTitle>
            <DialogDescription>负责人只能选择主题协作者。</DialogDescription>
          </DialogHeader>
          <label className="block space-y-1.5 text-sm">
            任务
            <input
              required
              maxLength={200}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              disabled={save.isPending}
              className={topicInputClass}
              placeholder="需要完成什么？"
            />
          </label>
          <label className="block space-y-1.5 text-sm">
            说明（可选）
            <textarea
              maxLength={4000}
              rows={4}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              disabled={save.isPending}
              className={topicInputClass}
            />
          </label>
          <label className="block space-y-1.5 text-sm">
            负责人
            <select
              required
              value={owner}
              onChange={(event) => setOwner(event.target.value)}
              disabled={save.isPending || !members.isSuccess}
              className={topicInputClass}
            >
              <option value="">选择负责人</option>
              {members.data?.map((member) => (
                <option key={member.user_id} value={member.user_id}>
                  {memberName(member)}
                </option>
              ))}
            </select>
          </label>
          {members.isError ? (
            <div role="alert">
              <p className="text-sm text-destructive">协作者加载失败</p>
              <Button type="button" className={topicButtonClass} onClick={() => void members.refetch()}>
                重试
              </Button>
            </div>
          ) : null}
          {task?.owner_left ? (
            <p className="text-xs text-muted-foreground">原负责人已离开，请选择新的负责人。</p>
          ) : null}
          <div className="space-y-1.5 text-sm">
            <label htmlFor="topic-task-date">截止日期（可选）</label>
            <div className="flex gap-2">
              <input
                id="topic-task-date"
                type="date"
                value={dueDate}
                onChange={(event) => setDueDate(event.target.value)}
                disabled={save.isPending}
                className={topicInputClass}
              />
              <select
                aria-label="快捷截止日期"
                value=""
                disabled={save.isPending}
                onChange={(event) => setQuickDate(event.target.value)}
                className="rounded-md border border-border bg-background px-2"
              >
                <option value="">快捷日期</option>
                <option value="tomorrow">明天</option>
                <option value="this-week">本周</option>
                <option value="next-week">下周</option>
              </select>
            </div>
          </div>
          {task ? (
            <label className="block space-y-1.5 text-sm">
              状态
              <select
                value={status}
                onChange={(event) => setStatus(event.target.value as ChatGroupTask["status"])}
                disabled={save.isPending}
                className={topicInputClass}
              >
                <option value="todo">待开始</option>
                <option value="doing">进行中</option>
                <option value="done">已完成</option>
              </select>
            </label>
          ) : (
            <div className="space-y-1">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={startAgent}
                  onChange={(event) => setStartAgent(event.target.checked)}
                  disabled={save.isPending}
                />
                让 BA 助手先开始处理
              </label>
              <p className="pl-6 text-xs text-muted-foreground">
                会创建只有你能看到的对话。任务完成后仍需手动勾选。
              </p>
            </div>
          )}
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" className={topicButtonClass} disabled={save.isPending} onClick={onClose}>
              取消
            </Button>
            <Button
              type="submit"
              className={`${topicButtonClass} bg-primary text-primary-foreground`}
              disabled={
                save.isPending || !title.trim() || !members.data?.some((member) => member.user_id === owner)
              }
            >
              {save.isPending ? <Loader2 size={15} className="animate-spin" /> : null}
              {save.isPending ? "保存中…" : task ? "保存" : startAgent ? "添加并让助手开始" : "添加任务"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
