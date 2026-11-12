import { chatGroupsApi } from "@/agent"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@blade-hq/ui/composites/dialog"
import { Button } from "@blade-hq/ui/composites/button"
import { Loader2 } from "lucide-react"
import { useState, type FormEvent } from "react"
import { toast } from "sonner"

interface CreateChatGroupDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (created: chatGroupsApi.ChatGroup) => Promise<unknown>
}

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
      const created = await chatGroupsApi.createChatGroup({
        name: groupName,
        instructions: instructions.trim(),
      })
      setName("")
      setInstructions("")
      onOpenChange(false)
      try {
        await onCreated(created)
      } catch (error) {
        console.error("[chat-groups] failed to refresh after creation", error)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "请稍后再试"
      toast.error(`创建工作空间失败：${message}`)
    } finally {
      setCreating(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="w-full max-w-lg gap-0 p-0">
        <form onSubmit={submit}>
          <DialogHeader className="border-b border-border px-5 py-4">
            <DialogTitle>新建工作空间</DialogTitle>
            <DialogDescription>
              共享介绍、任务和资产，各自的对话只有自己可见。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 px-5 py-5">
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-foreground">
                工作空间名称
              </span>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                disabled={creating}
                maxLength={80}
                placeholder="例如：第三季度市场计划"
                className="h-10 w-full rounded-md border border-border bg-transparent px-3 text-sm outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-foreground">
                工作空间介绍 <span className="font-normal text-muted-foreground">（可选）</span>
              </span>
              <textarea
                value={instructions}
                onChange={(event) => setInstructions(event.target.value)}
                disabled={creating}
                maxLength={2000}
                rows={5}
                placeholder="介绍工作空间的目标、背景和工作要求"
                className="w-full resize-y rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
              />
              <span className="block text-xs leading-5 text-muted-foreground">
                工作空间介绍会提供给协作者在该工作空间下的助手对话作为上下文。
              </span>
            </label>
          </div>
          <DialogFooter className="border-t border-border px-5 py-4 sm:justify-end">
            <Button
              type="button"
              onClick={() => setOpen(false)}
              disabled={creating}
              className="rounded-md px-3 py-2 text-sm text-muted-foreground hover:bg-accent disabled:opacity-50"
            >
              取消
            </Button>
            <Button
              type="submit"
              disabled={!name.trim() || creating}
              className="inline-flex items-center justify-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {creating ? <Loader2 size={15} className="animate-spin" /> : null}
              {creating ? "创建中…" : "创建工作空间"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
