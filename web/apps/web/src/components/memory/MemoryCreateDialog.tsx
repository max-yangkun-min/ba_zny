import { memoriesApi } from "@/agent"
import { MEMORY_CONTENT_MAX_LENGTH } from "@/components/memory/constants"
import { useMutation } from "@tanstack/react-query"
import { Loader2, X } from "lucide-react"
import { useState } from "react"

interface MemoryCreateDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: () => void
}

type MemoryScope = "user" | "biz_role" | "skill_comment"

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

  if (!open) return null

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
    // biome-ignore lint/a11y/useKeyWithClickEvents: backdrop overlay, not interactive
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={() => {
        if (!mutation.isPending) closeDialog()
      }}
    >
      {/* 弹窗高度封顶、表单区自己滚：窗口矮或表单变长时，底部的取消/保存不能被裁掉。 */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: stop propagation on modal container */}
      <div
        className="flex max-h-[calc(100vh-2rem)] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-[hsl(var(--border))] px-4 py-3">
          <div className="font-mono text-sm font-semibold text-[hsl(var(--foreground))]">
            新增记忆
          </div>
          <button
            type="button"
            onClick={closeDialog}
            disabled={mutation.isPending}
            className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:opacity-50"
            aria-label="关闭新增记忆弹窗"
          >
            <X size={14} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
          <div className="space-y-2">
            <label
              htmlFor="memory-content-input"
              className="block text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]"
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
              className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))]"
              disabled={mutation.isPending}
            />
            <div className="flex items-center justify-between text-xs">
              <span className="text-[hsl(var(--muted-foreground))]">
                简明扼要描述你希望 Agent 记住的偏好或经验
              </span>
              <span
                className={
                  content.length > MEMORY_CONTENT_MAX_LENGTH
                    ? "text-[hsl(var(--swf-danger))]"
                    : "text-[hsl(var(--muted-foreground))]"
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
              className="block text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]"
            >
              类型
            </label>
            <select
              id="memory-type-select"
              value={type}
              onChange={(e) => setType(e.target.value as "feedback" | "experience")}
              disabled={mutation.isPending}
              className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))]"
            >
              <option value="feedback">用户反馈（偏好、约束）</option>
              <option value="experience">试错经验（实践总结）</option>
            </select>
          </div>

          <div className="space-y-2">
            <label
              htmlFor="memory-scope-select"
              className="block text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]"
            >
              归属
            </label>
            <select
              id="memory-scope-select"
              value={scope}
              onChange={(e) => setScope(e.target.value as MemoryScope)}
              disabled={mutation.isPending}
              className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))]"
            >
              <option value="user">我的记忆</option>
              <option value="biz_role">业务角色共享记忆</option>
              <option value="skill_comment">Skill Comment</option>
            </select>
          </div>

          {scope !== "user" && (
            <div className="space-y-2">
              <label
                htmlFor="memory-owner-input"
                className="block text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]"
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
                className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))]"
              />
            </div>
          )}

          <div className="space-y-2">
            <label
              htmlFor="memory-topic-input"
              className="block text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]"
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
              className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))]"
            />
          </div>

          {submitError && (
            <div className="rounded-md border border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] px-3 py-2 text-xs text-[hsl(var(--swf-danger))]">
              {submitError}
            </div>
          )}
          {ownerError && <p className="text-xs text-[hsl(var(--swf-danger))]">{ownerError}</p>}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[hsl(var(--border))] px-4 py-3">
          <button
            type="button"
            onClick={closeDialog}
            disabled={mutation.isPending}
            className="rounded-md px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={!!contentError || !!ownerError || mutation.isPending}
            className="inline-flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {mutation.isPending && <Loader2 className="h-3 w-3 animate-spin" />}
            保存
          </button>
        </div>
      </div>
    </div>
  )
}
