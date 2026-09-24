import { chatGroupsApi } from "@/agent"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@blade-hq/ui/composites/dialog"
import { Loader2 } from "lucide-react"
import { useState, type FormEvent } from "react"
import { toast } from "sonner"

interface CreateChatGroupDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: () => Promise<unknown>
}

/** 桌面和移动端共用同一套分组创建交互与失败恢复。 */
export function CreateChatGroupDialog({
  open,
  onOpenChange,
  onCreated,
}: CreateChatGroupDialogProps) {
  const [name, setName] = useState("")
  const [instructions, setInstructions] = useState("")
  const [creating, setCreating] = useState(false)

  function setOpen(nextOpen: boolean) {
    if (creating) return
    if (!nextOpen) {
      setName("")
      setInstructions("")
    }
    onOpenChange(nextOpen)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const groupName = name.trim()
    if (!groupName || creating) return
    setCreating(true)
    try {
      await chatGroupsApi.createChatGroup({
        name: groupName,
        instructions: instructions.trim(),
      })
      setName("")
      setInstructions("")
      onOpenChange(false)
      try {
        await onCreated()
      } catch (error) {
        console.error("[chat-groups] failed to refresh after creation", error)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "请稍后再试"
      toast.error(`创建分组失败：${message}`)
    } finally {
      setCreating(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="w-full max-w-lg gap-0 p-0">
        <form onSubmit={submit}>
          <DialogHeader className="border-b border-[hsl(var(--border))] px-5 py-4">
            <DialogTitle>新建分组</DialogTitle>
            <DialogDescription>
              把相关会话放在一起，并为它们提供统一的工作要求。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 px-5 py-5">
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-[hsl(var(--foreground))]">
                分组名称
              </span>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                disabled={creating}
                maxLength={80}
                placeholder="例如：第三季度市场计划"
                className="h-10 w-full rounded-md border border-[hsl(var(--border))] bg-transparent px-3 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))] disabled:opacity-60"
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-[hsl(var(--foreground))]">
                分组指令 <span className="font-normal text-[hsl(var(--muted-foreground))]">（可选）</span>
              </span>
              <textarea
                value={instructions}
                onChange={(event) => setInstructions(event.target.value)}
                disabled={creating}
                maxLength={2000}
                rows={5}
                placeholder="告诉智能体在这个分组中需要遵循的规则"
                className="w-full resize-y rounded-md border border-[hsl(var(--border))] bg-transparent px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))] disabled:opacity-60"
              />
              <span className="block text-xs leading-5 text-[hsl(var(--muted-foreground))]">
                分组指令会被该分组下的全部会话看到。
              </span>
            </label>
          </div>
          <DialogFooter className="border-t border-[hsl(var(--border))] px-5 py-4 sm:justify-end">
            <button
              type="button"
              onClick={() => setOpen(false)}
              disabled={creating}
              className="rounded-md px-3 py-2 text-sm text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={!name.trim() || creating}
              className="inline-flex items-center justify-center gap-2 rounded-md bg-[hsl(var(--primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {creating ? <Loader2 size={15} className="animate-spin" /> : null}
              {creating ? "创建中…" : "创建分组"}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
