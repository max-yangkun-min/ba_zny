import type { PrimarySkillParallelMode as ParallelMode } from "@/agent"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { X } from "lucide-react"
import { useEffect, useState } from "react"

interface Props {
  modes: ParallelMode[]
  /** 弹出时预填的基准任务文本（通常是 ChatInput 当前草稿） */
  initialText: string
  /**
   * 勾选确认后触发；调用方负责把 picks × baseText 转成实际的 createSession 调用。
   * Dialog 本身不知道 skill / session 细节。
   */
  onLaunch: (picks: ParallelMode[], baseText: string) => void | Promise<void>
  onClose: () => void
  /** 单选模式（方案拟制）。默认 false = 多选（并行拟制）。 */
  singleSelect?: boolean
  /** 标题与按钮文案覆盖。 */
  title?: string
}

/**
 * 方案生成浮层（R2）。
 * 维度选择 + 基准任务文本框 + 启动按钮。
 * - singleSelect=false（默认）：多选 → 并行拟制多个 session
 * - singleSelect=true：单选 → 方案拟制 1 个 session
 */
export function ParallelLaunchDialog({
  modes,
  initialText,
  onLaunch,
  onClose,
  singleSelect = false,
  title,
}: Props) {
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [baseText, setBaseText] = useState(initialText)
  const [isLaunching, setIsLaunching] = useState(false)

  // initialText 在 modal 打开中途变更时（例如其他地方编辑了草稿），同步到本地
  useEffect(() => {
    setBaseText(initialText)
  }, [initialText])

  const toggle = (id: string) => {
    setSelected((prev) => {
      if (singleSelect) {
        return prev.has(id) ? new Set() : new Set([id])
      }
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleLaunch = async () => {
    const picks = modes.filter((m) => selected.has(m.id))
    if (picks.length === 0) return
    setIsLaunching(true)
    try {
      await onLaunch(picks, baseText)
    } finally {
      setIsLaunching(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        className="max-w-md gap-0 overflow-hidden p-0"
        showCloseButton={false}
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
      >
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-4 py-3">
          <DialogTitle className="text-sm font-semibold text-[hsl(var(--foreground))]">
            {title ?? (singleSelect ? "方案拟制" : "并行拟制")}
          </DialogTitle>
          <button
            type="button"
            onClick={onClose}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            <X size={14} />
          </button>
        </div>

        <div className="flex flex-col gap-4 p-4">
          <div>
            <div className="mb-2 text-xs font-medium text-[hsl(var(--foreground))]">
              {singleSelect ? "选择权重维度" : "选择权重维度（可多选）"}
            </div>
            <div className="flex flex-col gap-2">
              {modes.map((mode) => {
                const isChecked = selected.has(mode.id)
                return (
                  <label
                    key={mode.id}
                    className={`flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2 transition-colors ${
                      isChecked
                        ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary)/0.08)]"
                        : "border-[hsl(var(--border))] hover:border-[hsl(var(--ring)/0.5)]"
                    }`}
                  >
                    <input
                      type={singleSelect ? "radio" : "checkbox"}
                      name={singleSelect ? "mode-pick" : undefined}
                      checked={isChecked}
                      onChange={() => toggle(mode.id)}
                      className="mt-0.5 shrink-0"
                    />
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <div className="text-sm font-medium text-[hsl(var(--foreground))]">
                        {mode.name}
                      </div>
                      <div className="truncate text-[11px] text-[hsl(var(--muted-foreground))]">
                        {mode.prompt_hint}
                      </div>
                    </div>
                  </label>
                )
              })}
            </div>
          </div>

          <div>
            <label
              className="mb-1.5 block text-xs font-medium text-[hsl(var(--foreground))]"
              htmlFor="parallel-base-text"
            >
              基准任务描述
            </label>
            <textarea
              id="parallel-base-text"
              value={baseText}
              onChange={(e) => setBaseText(e.target.value)}
              placeholder="请描述本次任务的基准输入..."
              rows={3}
              className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] focus:border-[hsl(var(--ring))] focus:outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
            />
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[hsl(var(--border))] px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handleLaunch}
            disabled={selected.size === 0 || isLaunching}
            className="rounded-md bg-[hsl(var(--primary))] px-4 py-1.5 text-xs font-semibold text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            {isLaunching
              ? "启动中..."
              : singleSelect
                ? "启动方案"
                : `启动 ${selected.size} 个方案`}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
