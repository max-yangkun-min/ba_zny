import { sessionsApi } from "@/agent"
import { Ghost } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

/** Anonymous chats have no recovery list; quota cleanup is owned by the server. */
export function CreateAnonymousSessionButton() {
  const [loading, setLoading] = useState(false)

  async function create() {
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
    <button type="button" disabled={loading} className="flex w-full items-start gap-2 rounded-lg px-3 py-2.5 text-left hover:bg-accent disabled:opacity-50" onClick={() => void create()}>
      <Ghost size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
      <span className="flex flex-col gap-1">
        <span className="text-sm">{loading ? "正在创建…" : "新建匿名对话"}</span>
        <span className="text-[11px] leading-relaxed text-muted-foreground">不进入历史列表，请及时下载产物。满额时自动清理最早的已停止对话。</span>
      </span>
    </button>
  )
}
