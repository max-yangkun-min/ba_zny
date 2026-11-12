import type { CompactionPreference } from "@blade-hq/agent-client"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@blade-hq/ui/components/select"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useBladeClient } from "@/agent"
import { toast } from "sonner"

export function SessionCompactionPreference({ sessionId, active }: { sessionId: string; active: boolean }) {
  const client = useBladeClient()
  const queries = useQueryClient()
  const queryKey = ["sessionConfiguration", sessionId]
  const config = useQuery({ queryKey, queryFn: () => client.sessions.getSessionConfiguration(sessionId), enabled: active })
  const save = useMutation({
    mutationFn: (preference: CompactionPreference) => {
      const current = config.data
      if (!current) throw new Error("请先读取整理偏好")
      return client.sessions.updateSessionConfiguration(sessionId, {
        version: `web-${crypto.randomUUID()}`, expected_revision: current.revision,
        compaction_preference: preference,
      })
    },
    onSuccess: (value) => queries.setQueryData(queryKey, value),
    onError: (error) => toast.error(error instanceof Error ? error.message : "保存整理偏好失败"),
  })
  return <div className="space-y-1 px-1">
    <label className="block text-[11px] text-muted-foreground" htmlFor={`compaction-preference-${sessionId}`}>对话整理</label>
    <Select value={config.data?.configuration.compaction_preference ?? "default"} disabled={!config.data || save.isPending} onValueChange={(value) => save.mutate(value as CompactionPreference)}>
      <SelectTrigger id={`compaction-preference-${sessionId}`} className="h-8 text-xs"><SelectValue /></SelectTrigger>
      <SelectContent><SelectItem value="default">常规</SelectItem><SelectItem value="economical">节省用量</SelectItem></SelectContent>
    </Select>
    {config.error ? <p role="alert" className="text-xs text-destructive">整理偏好读取失败，请重新打开设置重试</p> : null}
  </div>
}
