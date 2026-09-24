import { memoriesApi } from "@/agent"
import { MEMORY_CONTENT_MAX_LENGTH } from "@/components/memory/constants"
import { Button } from "@blade-hq/ui/composites/button"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@blade-hq/ui/composites/select"
import { useMutation } from "@tanstack/react-query"
import { Loader2, X } from "lucide-react"
import { useState } from "react"

interface MemoryCreateDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: () => void
}

type MemoryScope = "user" | "biz_role" | "skill_comment"

// 与同弹窗里的输入框同尺寸：38px 高、圆角、卡片底，聚焦只变边框色。
const SELECT_TRIGGER_CLASS =
  "!h-[38px] w-full rounded-lg border-border bg-card px-3 text-sm text-foreground focus:border-ring focus-visible:ring-0 dark:bg-card dark:hover:bg-card"

export function MemoryCreateDialog({
  open,
  onOpenChange,
  onCreated,
}: MemoryCreateDialogProps) {
  const [content, setContent] = useState("")
  const [type, setType] = useState<"feedback" | "experience">("feedback")
  const [scope, setScope] = useState<MemoryScope>("user")
  const [owner, setOwner] = useState("")
  const [topic, setTopic] = useState("")
  const [submitError, setSubmitError] = useState<string | null>(null)

  const trimmed = content.trim()
  const contentError = !trimmed
    ? "内容不能为空"
    : content.length > MEMORY_CONTENT_MAX_LENGTH
      ? `内容不能超过 ${MEMORY_CONTENT_MAX_LENGTH} 字`
      : null
  const ownerError =
    scope !== "user" && !owner.trim()
      ? scope === "biz_role"
        ? "业务角色标识不能为空"
        : "Skill 标识不能为空"
      : null

  const reset = () => {
    setContent("")
    setType("feedback")
    setScope("user")
    setOwner("")
    setTopic("")
    setSubmitError(null)
  }

  const closeDialog = () => {
    reset()
    onOpenChange(false)
  }

  const mutation = useMutation({
    mutationFn: memoriesApi.createMemory,
    onSuccess: () => {
      onCreated()
      reset()
      onOpenChange(false)
    },
    onError: (err: Error) => {
      setSubmitError(err.message || "保存失败，请稍后重试")
    },
  })

  const submit = () => {
    if (contentError || ownerError || mutation.isPending) return
    setSubmitError(null)
    const trimmedOwner = owner.trim()
    mutation.mutate({
      content: trimmed,
      type,
      record_type: scope === "skill_comment" ? "skill_comment" : "memory",
      scope,
      owner: scope === "user" ? null : trimmedOwner || null,
      skill_name: scope === "skill_comment" ? trimmedOwner || null : null,
      topic: topic.trim() || null,
    })
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen || mutation.isPending) return
        closeDialog()
      }}
    >
      {/* 弹窗高度封顶、表单区自己滚：窗口矮或表单变长时，底部的取消/保存不能被裁掉。 */}
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[calc(100vh-2rem)] w-full max-w-md flex-col gap-0 overflow-hidden p-0"
        // 之前手写的遮罩本来就没接点击外部/Esc 关闭，只能靠显式按钮——填到一半的
        // 记忆内容不该被意外关闭丢掉。
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
          <DialogTitle className="font-mono text-sm font-semibold text-foreground">
            新增记忆
          </DialogTitle>
          <button
            type="button"
            onClick={closeDialog}
            disabled={mutation.isPending}
            className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            aria-label="关闭新增记忆弹窗"
          >
            <X size={14} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
          <div className="space-y-2">
            <label
              htmlFor="memory-content-input"
              className="block text-[11px] font-medium tracking-wide text-muted-foreground"
            >
              内容
            </label>
            <textarea
              id="memory-content-input"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !mutation.isPending) {
                  e.preventDefault()
                  closeDialog()
                }
              }}
              rows={4}
              maxLength={MEMORY_CONTENT_MAX_LENGTH + 1}
              placeholder="例如：所有 PPT 默认使用蓝白配色"
              className="w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-ring"
              disabled={mutation.isPending}
            />
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">
                简明扼要描述你希望 Agent 记住的偏好或经验
              </span>
              <span
                className={
                  content.length > MEMORY_CONTENT_MAX_LENGTH
                    ? "text-[hsl(var(--swf-danger))]"
                    : "text-muted-foreground"
                }
              >
                {content.length}/{MEMORY_CONTENT_MAX_LENGTH}
              </span>
            </div>
            {contentError && content.length > 0 && (
              <p className="text-xs text-[hsl(var(--swf-danger))]">{contentError}</p>
            )}
          </div>

          <div className="space-y-2">
            <label
              htmlFor="memory-type-select"
              className="block text-[11px] font-medium tracking-wide text-muted-foreground"
            >
              类型
            </label>
            <Select
              value={type}
              onValueChange={(value) => setType(value as "feedback" | "experience")}
              disabled={mutation.isPending}
            >
              <SelectTrigger id="memory-type-select" className={SELECT_TRIGGER_CLASS}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="feedback">用户反馈（偏好、约束）</SelectItem>
                <SelectItem value="experience">试错经验（实践总结）</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <label
              htmlFor="memory-scope-select"
              className="block text-[11px] font-medium tracking-wide text-muted-foreground"
            >
              归属
            </label>
            <Select
              value={scope}
              onValueChange={(value) => setScope(value as MemoryScope)}
              disabled={mutation.isPending}
            >
              <SelectTrigger id="memory-scope-select" className={SELECT_TRIGGER_CLASS}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="user">我的记忆</SelectItem>
                <SelectItem value="biz_role">业务角色共享记忆</SelectItem>
                <SelectItem value="skill_comment">Skill Comment</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {scope !== "user" && (
            <div className="space-y-2">
              <label
                htmlFor="memory-owner-input"
                className="block text-[11px] font-medium tracking-wide text-muted-foreground"
              >
                {scope === "biz_role" ? "业务角色标识" : "Skill 标识"}
              </label>
              <input
                id="memory-owner-input"
                type="text"
                value={owner}
                onChange={(e) => setOwner(e.target.value)}
                maxLength={255}
                placeholder={
                  scope === "biz_role"
                    ? "例如：solution:product/biz_role:frontend"
                    : "例如：dev"
                }
                disabled={mutation.isPending}
                className="w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-ring"
              />
            </div>
          )}

          <div className="space-y-2">
            <label
              htmlFor="memory-topic-input"
              className="block text-[11px] font-medium tracking-wide text-muted-foreground"
            >
              主题（可选）
            </label>
            <input
              id="memory-topic-input"
              type="text"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              maxLength={255}
              placeholder="例如：prd_structure"
              disabled={mutation.isPending}
              className="w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-ring"
            />
          </div>

          {submitError && (
            <div className="rounded-md border border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] px-3 py-2 text-xs text-[hsl(var(--swf-danger))]">
              {submitError}
            </div>
          )}
          {ownerError && <p className="text-xs text-[hsl(var(--swf-danger))]">{ownerError}</p>}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-3">
          <Button
            type="button"
            onClick={closeDialog}
            disabled={mutation.isPending}
            className="rounded-md px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            取消
          </Button>
          <Button
            type="button"
            onClick={submit}
            disabled={!!contentError || !!ownerError || mutation.isPending}
            className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {mutation.isPending && <Loader2 className="h-3 w-3 animate-spin" />}
            保存
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
