import {
  computerDaemonVersion,
  computerOS,
  computerPlatformLabel,
  computerState,
  sortComputers,
  type AccountComputer,
  type ComputerState,
  type SessionComputer,
} from "@blade-hq/agent-client/internal"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useMemo } from "react"
import { Loader2, Plus } from "lucide-react"
import { queryKeys } from "@/lib/query-keys"
import { OSIcon } from "./OSIcon"
import { apiFetch, getClient } from "../../api/client"


export const ACCOUNT_COMPUTERS_QUERY_KEY = queryKeys.computers.accountComputers

function sessionComputersKey(sessionId: string) {
  return ["session-computers", sessionId] as const
}

const STATE_HINT: Record<ComputerState, string> = {
  enabled: "",
  offline: "离线",
  idle: "",
}

function asSessionComputer(computer: AccountComputer): SessionComputer {
  return {
    id: computer.id,
    label: computer.label,
    hostname: computer.hostname ?? null,
    os: computer.os ?? null,
    arch: computer.arch ?? null,
    home: null,
    workspace: computer.workspace ?? null,
    blade_home: computer.blade_home ?? null,
    allowed_paths: [],
    agent_runtimes: [],
    daemon_version: computer.daemon_version ?? null,
    created_at: computer.created_at,
    last_seen_at: computer.last_seen_at ?? null,
    online: computer.online,
    enabled: true,
  }
}

export function ComputerPickerPanel({
  sessionId,
  onConnectComputer,
  query = "",
  excludedSelection,
  onExcludedSelectionChange,
}: {
  sessionId: string | null
  onConnectComputer: () => void
  query?: string
  excludedSelection?: string[]
  onExcludedSelectionChange?: (ids: string[]) => void
}) {
  const queryClient = useQueryClient()

  const account = useQuery({
    queryKey: ACCOUNT_COMPUTERS_QUERY_KEY,
    queryFn: () => getClient().computers.listAccount(),
  })

  const session = useQuery({
    queryKey: sessionComputersKey(sessionId ?? ""),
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
      void queryClient.invalidateQueries({ queryKey: sessionComputersKey(sessionId ?? "") })
    },
  })

  const computers = useMemo(() => {
    const accountRows = account.data?.computers ?? []
    if (!sessionId) return sortComputers(accountRows.map(asSessionComputer))
    const sessionRows = session.data?.computers ?? []
    if (sessionRows.length > 0) return sortComputers(sessionRows)
    return sortComputers(accountRows.map(asSessionComputer))
  }, [account.data, session.data, sessionId])

  const needle = query.trim().toLowerCase()
  const visible = needle
    ? computers.filter((computer) => computer.label.toLowerCase().includes(needle))
    : computers

  const authoritative = sessionId ? session : account
  const usingSession = Boolean(sessionId) && (session.data?.computers?.length ?? 0) > 0
  if (authoritative.isPending || (sessionId && !usingSession && account.isPending)) {
    return (
      <PanelNote>
        <Loader2 size={12} className="mr-1 inline animate-spin" />
        正在读取…
      </PanelNote>
    )
  }
  const failed = sessionId ? session.isError && !usingSession : account.isError
  if (failed) {
    return (
      <PanelNote tone="error">
        <span>读取电脑列表失败。</span>
        <button
          type="button"
          className="ml-1 underline"
          onClick={() => {
            void queryClient.invalidateQueries({ queryKey: ACCOUNT_COMPUTERS_QUERY_KEY })
            if (sessionId) void queryClient.invalidateQueries({ queryKey: sessionComputersKey(sessionId) })
          }}
        >
          重试
        </button>
        <ConnectComputerButton onConnectComputer={onConnectComputer} />
      </PanelNote>
    )
  }

  return (
    <div className="py-0.5">
      {visible.length > 0 ? (
        <div className="px-3 pb-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
          {sessionId ? "勾选本次对话可以使用的电脑" : "默认可用，取消勾选的电脑不会参与这段对话（发送时生效）"}
        </div>
      ) : null}
      {visible.length === 0 ? (
        <PanelNote>
          {needle ? "没有匹配的电脑。" : "还没有连接任何电脑。"}
          <ConnectComputerButton onConnectComputer={onConnectComputer} />
        </PanelNote>
      ) : null}
      {visible.map((computer) => {
        const state = computerState(computer)
        const version = computerDaemonVersion(computer)
        const checked = sessionId ? computer.enabled : !(excludedSelection ?? []).includes(computer.id)
        const hint = STATE_HINT[state]
        return (
          <label
            key={computer.id}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors cursor-pointer hover:bg-[hsl(var(--accent))]"
          >
            <input
              type="checkbox"
              checked={checked}
              disabled={toggle.isPending}
              aria-label={`${computer.label} 本次对话可用`}
              onChange={(event) => {
                if (!sessionId) {
                  const current = excludedSelection ?? []
                  onExcludedSelectionChange?.(
                    event.target.checked
                      ? current.filter((id) => id !== computer.id)
                      : [...current, computer.id],
                  )
                  return
                }
                toggle.mutate({ id: computer.id, enabled: event.target.checked })
              }}
              className="size-3 shrink-0 accent-[hsl(var(--primary))]"
            />
            <OSIcon kind={computerOS(computer)} title={computerPlatformLabel(computer)} />
            <span className="min-w-0 flex-1 truncate text-[11px]" title={computer.label}>
              {computer.label}
            </span>
            {version ? (
              <span
                className="shrink-0 rounded border border-[hsl(var(--border))] px-1 py-px text-[9px] text-[hsl(var(--muted-foreground))]"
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
              title={computer.online ? "在线" : "离线"}
            />
            {hint ? (
              <span className="shrink-0 text-[10px] text-[hsl(var(--muted-foreground))]">{hint}</span>
            ) : null}
          </label>
        )
      })}
      {visible.length > 0 ? <ConnectComputerButton onConnectComputer={onConnectComputer} /> : null}
      {toggle.error ? (
        <div className="px-3 pt-0.5 text-[10px] text-[hsl(var(--destructive))]">没改成功，稍后再试。</div>
      ) : null}
    </div>
  )
}

function ConnectComputerButton({ onConnectComputer }: { onConnectComputer: () => void }) {
  return (
    <button
      type="button"
      onClick={onConnectComputer}
      className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
    >
      <Plus size={12} aria-hidden="true" />
      连接电脑
    </button>
  )
}

function PanelNote({ children, tone }: { children: React.ReactNode; tone?: "error" }) {
  return (
    <div
      className={`px-3 py-1.5 text-[11px] ${
        tone === "error" ? "text-[hsl(var(--destructive))]" : "text-[hsl(var(--muted-foreground))]"
      }`}
    >
      {children}
    </div>
  )
}
