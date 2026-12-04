import { sessionsApi } from "@/agent"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import { Ghost, MessageSquarePlus } from "lucide-react"
import { type ReactElement, useState } from "react"
import { toast } from "sonner"

export function NewConversationMenu({ trigger, label, onNewChat }: {
  trigger: ReactElement
  label: string
  onNewChat: () => void
}) {
  const [loading, setLoading] = useState(false)

  // Enter the anonymous route with a fresh client and its own session identity.
  async function createAnonymous() {
    setLoading(true)
    try {
      const { session_id } = await sessionsApi.createSessionWithRequest({ anonymous: true })
      window.location.assign(`/anonymous/${session_id}`)
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "创建失败，请重试")
      setLoading(false)
    }
  }

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={4} className="w-60">
        <DropdownMenuItem onSelect={onNewChat}>
          <MessageSquarePlus size={16} aria-hidden="true" />
          {label}
        </DropdownMenuItem>
        <DropdownMenuItem disabled={loading} className="items-start" onSelect={(event) => {
          event.preventDefault()
          void createAnonymous()
        }}>
          <Ghost size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="flex flex-col gap-1">
            <span>{loading ? "正在创建…" : "新建匿名对话"}</span>
            <span className="text-[11px] leading-relaxed text-muted-foreground">不进入历史列表，请及时下载产物。满额时自动清理最早的已停止对话。</span>
          </span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
