import type { ScheduledTaskData } from "@/agent"
import { Button } from "@blade-hq/ui/composites/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@blade-hq/ui/components/collapsible"
import { Switch } from "@blade-hq/ui/composites/switch"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { ChevronDown, ChevronUp, Loader2, X } from "lucide-react"
import { type ReactNode, useState } from "react"
import { SchedulePicker } from "./SchedulePicker"
import { useScheduledTaskForm } from "./use-scheduled-task-form"

export function ScheduledTaskDialog({
  task,
  onClose,
}: {
  task: ScheduledTaskData | null
  onClose: () => void
}) {
  const { form, setForm, setExpirationTouched, formError, isSaving, submit } =
    useScheduledTaskForm(task, onClose)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const isEditing = Boolean(task)

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        className="flex max-h-[85vh] w-full max-w-xl flex-col gap-0 overflow-hidden p-0 text-foreground"
        showCloseButton={false}
        // 表单可能有未保存的标题/提示词/排期，点击外部或按 Esc 意外关掉会丢失
        // 输入——之前手写的遮罩本来就没接这两种隐式关闭，只能靠头部/底部的
        // 显式按钮关闭，这里保持原有行为，不能让 Radix 默认的隐式关闭生效。
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
      >
        <div className="flex items-center justify-between border-b border-border px-6 py-4">
          <DialogTitle className="text-base font-semibold">
            {isEditing ? "编辑定时任务" : "新建定时任务"}
          </DialogTitle>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label="关闭"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
          <DarkField label="标题">
            <input
              type="text"
              aria-label="定时任务标题"
              value={form.title}
              onChange={(event) => setForm((current) => ({ ...current, title: event.target.value }))}
              className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
              placeholder="例如：发送周度市场简报"
            />
          </DarkField>

          <DarkField label="周期">
            <SchedulePicker
              value={form.schedule}
              onChange={(schedule) => setForm((current) => ({ ...current, schedule }))}
            />
          </DarkField>

          <div className="space-y-3">
            <label className="flex items-center gap-2 text-sm text-foreground">
              <input
                type="checkbox"
                aria-label="设置过期日期"
                checked={form.hasExpiration}
                onChange={(event) => {
                  setExpirationTouched(true)
                  setForm((current) => ({ ...current, hasExpiration: event.target.checked }))
                }}
                className="h-4 w-4 rounded border-border bg-background"
              />
              设置过期日期
            </label>
            {form.hasExpiration ? (
              <input
                type="date"
                aria-label="过期日期"
                value={form.expiresDate}
                onChange={(event) => {
                  setExpirationTouched(true)
                  setForm((current) => ({ ...current, expiresDate: event.target.value }))
                }}
                className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus:border-ring"
              />
            ) : null}
          </div>

          <DarkField label="提示词">
            <textarea
              aria-label="任务提示词"
              value={form.prompt}
              onChange={(event) => setForm((current) => ({ ...current, prompt: event.target.value }))}
              className="min-h-32 w-full resize-y rounded-md border border-border bg-background px-3 py-2 text-sm leading-6 text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
              placeholder="任务触发时希望助手做什么？"
            />
          </DarkField>

          <div className="flex items-center justify-between gap-4 rounded-lg border border-border bg-[hsl(var(--muted))/0.4] px-4 py-3">
            <div>
              <div className="text-sm font-medium">跳过确认</div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                发送、发布或提交前无需人工确认。
              </div>
            </div>
            <Switch
              aria-label="跳过确认"
              checked={form.skipConfirmations}
              onCheckedChange={() =>
                setForm((current) => ({
                  ...current,
                  skipConfirmations: !current.skipConfirmations,
                }))
              }
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                form.skipConfirmations
                  ? "bg-primary"
                  : "bg-muted"
              }`}
              thumbClassName={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
                form.skipConfirmations ? "translate-x-5" : "translate-x-0.5"
              }`}
            />
          </div>

          <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
            <CollapsibleTrigger className="flex w-full items-center justify-between rounded-lg border border-border bg-[hsl(var(--muted))/0.4] px-4 py-3 text-sm font-medium text-foreground">
              高级设置
              {advancedOpen ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
            </CollapsibleTrigger>
            <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
              <div className="mt-3 rounded-lg border border-border bg-[hsl(var(--muted))/0.4] p-4">
                <DarkField label="模型">
                  <input
                    type="text"
                    aria-label="任务模型"
                    value={form.model}
                    onChange={(event) =>
                      setForm((current) => ({ ...current, model: event.target.value }))
                    }
                    className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
                    placeholder="默认"
                  />
                </DarkField>
              </div>
            </CollapsibleContent>
          </Collapsible>

          {formError ? <div className="text-sm text-[hsl(var(--swf-danger))]">{formError}</div> : null}
        </div>

        <div className="flex justify-end gap-3 border-t border-border px-6 py-4">
          <Button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            className="rounded-md px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-accent disabled:opacity-50"
          >
            取消
          </Button>
          <Button
            type="button"
            onClick={submit}
            disabled={isSaving}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-60"
          >
            {isSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            保存
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function DarkField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-2">
      <div className="text-sm font-medium text-foreground">{label}</div>
      {children}
    </div>
  )
}
