import {
  canToggleComputer,
  computerDaemonVersion,
  computerOS,
  computerPlatformLabel,
  computerState,
  sortComputers,
  type SessionComputer,
} from "@blade-hq/agent-client"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2 } from "lucide-react"
import { OSIcon } from "./OSIcon"
import { apiFetch } from "../../api/client"

/**
 * 「连接到我的电脑」浮层里的电脑清单。
 *
 * 勾选决定本次会话能操作哪些电脑，**默认一台都不能用**——要先在这里勾上，
 * 智能体才动得了那台机器。
 *
 * 「在线」和「可用」是两件独立的事：离线的电脑也能先勾上，等它连上就直接能用。
 *
 * 状态判定（该显示成什么）全部来自 `@blade-hq/agent-client`，这里只管样式和排版。
 * 判定各写一份必然分叉，然后一边的兜底会把另一边的错误盖住（#1597）。
 */

function computersKey(sessionId: string) {
  return ["session-computers", sessionId] as const
}

const STATE_HINT: Record<ReturnType<typeof computerState>, string> = {
  primary: "本次会话就在这台电脑上",
  enabled: "",
  offline: "离线",
  idle: "",
}

export function ComputerPickerPanel({ sessionId }: { sessionId: string | null }) {
  const queryClient = useQueryClient()

  const { data, isPending, error } = useQuery({
    queryKey: computersKey(sessionId ?? ""),
    queryFn: () =>
      apiFetch<{ computers: SessionComputer[] }>(
        `/api/sessions/${encodeURIComponent(sessionId ?? "")}/computers`,
      ),
    enabled: Boolean(sessionId),
  })

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      apiFetch<SessionComputer>(
        `/api/sessions/${encodeURIComponent(sessionId ?? "")}/computers/${encodeURIComponent(id)}/enabled`,
        { method: "PUT", body: JSON.stringify({ enabled }) },
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: computersKey(sessionId ?? "") })
    },
  })

  if (!sessionId) {
    return <PanelNote>开始对话之后，就能在这里选本次对话可以使用哪些电脑。</PanelNote>
  }
  if (isPending) {
    return (
      <PanelNote>
        <Loader2 size={12} className="mr-1 inline animate-spin" />
        正在读取…
      </PanelNote>
    )
  }
  if (error) {
    return <PanelNote>读取电脑列表失败，稍后再试。</PanelNote>
  }

  const computers = sortComputers(data?.computers ?? [])
  if (computers.length === 0) {
    return (
      <PanelNote>
        还没有连接任何电脑。到「设置 → 设备与连接」下载并连接一台，再回来这里选。
      </PanelNote>
    )
  }

  return (
    <div className="py-1">
      <div className="px-3 pb-1 text-[10px] text-[hsl(var(--muted-foreground))]">
        勾选本次对话可以使用的电脑
      </div>
      {computers.map((computer) => {
        const state = computerState(computer)
        const editable = canToggleComputer(computer) && !toggle.isPending
        const hint = STATE_HINT[state]
        const version = computerDaemonVersion(computer)
        return (
          <label
            key={computer.id}
            className={`flex w-full items-center gap-2 px-3 py-2 text-left transition-colors ${
              editable ? "cursor-pointer hover:bg-[hsl(var(--accent))]" : "cursor-default"
            }`}
          >
            <input
              type="checkbox"
              checked={computer.enabled}
              disabled={!editable}
              onChange={(event) =>
                toggle.mutate({ id: computer.id, enabled: event.target.checked })
              }
              className="size-3 shrink-0 accent-[hsl(var(--primary))]"
            />
            <OSIcon
              kind={computerOS(computer)}
              title={computerPlatformLabel(computer)}
            />
            <span className="min-w-0 flex-1 truncate" title={computer.label}>
              {computer.label}
            </span>
            {version ? (
              <span
                className="shrink-0 rounded border border-[hsl(var(--border))] px-1 py-px text-[10px] text-[hsl(var(--muted-foreground))]"
                title={`连接程序版本 ${version}`}
              >
                {version}
              </span>
            ) : null}
            <span
              aria-hidden
              className={`size-1.5 shrink-0 rounded-full ${
                computer.online ? "bg-emerald-500" : "bg-[hsl(var(--muted-foreground))]"
              }`}
            />
            {hint ? (
              <span className="shrink-0 text-[10px] text-[hsl(var(--muted-foreground))]">
                {hint}
              </span>
            ) : null}
          </label>
        )
      })}
      {toggle.error ? (
        <div className="px-3 pt-1 text-[10px] text-[hsl(var(--destructive))]">
          没改成功，稍后再试。
        </div>
      ) : null}
    </div>
  )
}

function PanelNote({ children }: { children: React.ReactNode }) {
  return (
    <div className="px-3 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
      {children}
    </div>
  )
}
