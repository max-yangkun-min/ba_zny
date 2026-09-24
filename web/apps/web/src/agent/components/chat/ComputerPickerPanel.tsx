import {
  canToggleComputer,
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

/**
 * 连接器面板里的电脑清单。
 *
 * 首页和会话共用同一份清单、同一套状态判定：
 *
 * - 账号事实（登记过哪些电脑、此刻在不在线）只读账号级目录，所以首页没有 sessionId
 *   也能看到真实的电脑，而不是"开始对话后才能查看"。
 * - 「可以在本次对话里操作」是另一件事，只有会话存在时才叠加会话授权。离线也能先选，
 *   等它上线就直接可用。
 * - 「在线」不等于「已授权」：勾选状态恒来自会话接口，账号目录永远不会把它标成可用。
 *
 * 状态判定（该显示成什么）全部来自 `@blade-hq/agent-client`，这里只管样式和排版。
 * 判定各写一份必然分叉，然后一边的兜底会把另一边的错误盖住（#1597）。
 */

export const ACCOUNT_COMPUTERS_QUERY_KEY = queryKeys.computers.accountComputers

function sessionComputersKey(sessionId: string) {
  return ["session-computers", sessionId] as const
}

const STATE_HINT: Record<ComputerState, string> = {
  primary: "本次对话就在这台电脑上",
  enabled: "",
  offline: "离线",
  idle: "",
}

/**
 * 把账号目录的一台机器补成「会话视角」的形状。
 *
 * 缺的字段显式给成"没授权"，而不是留给调用方猜测：默认一台都不能用，要先勾上，
 * 智能体才动得了那台机器。
 */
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
    enabled: false,
    is_primary: false,
  }
}

export function ComputerPickerPanel({
  sessionId,
  onConnectComputer,
  query = "",
  pendingSelection,
  onPendingSelectionChange,
}: {
  sessionId: string | null
  /** 打开设置里的「设备与连接」；弹层与草稿由宿主负责收起与保留。 */
  onConnectComputer: () => void
  /** 当前连接器面板的搜索词，只做本地过滤。 */
  query?: string
  /** 首页待创建会话的电脑草稿；会话存在时不用。 */
  pendingSelection?: string[]
  onPendingSelectionChange?: (ids: string[]) => void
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
    // 会话视角优先：它才知道本会话的授权、主运行时与最新的在线状态。
    const sessionRows = session.data?.computers ?? []
    if (sessionRows.length > 0) return sortComputers(sessionRows)
    return sortComputers(accountRows.map(asSessionComputer))
  }, [account.data, session.data, sessionId])

  const needle = query.trim().toLowerCase()
  const visible = needle
    ? computers.filter((computer) => computer.label.toLowerCase().includes(needle))
    : computers

  // 会话存在时，清单以会话接口为准（账号目录只用来兜底/补首页）。所以只有真正在
  // 用的那一路才决定"正在读取"与"读取失败"：账号目录出错不该把一个本来可用的
  // 会话电脑清单说成故障，也不该让用户看不到、勾不上本会话的电脑。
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
  // 读取失败要显示失败与重试，不能伪装成"没有电脑"。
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
        // 勾选框需要一句可见的说明：只有屏幕阅读器读到的 aria-label 不够，非技术
        // 用户会把在线绿点当成"已经能用"。在线只是它连着后端，能不能用看勾选。
        <div className="px-3 pb-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
          {sessionId ? "勾选本次对话可以使用的电脑" : "勾选后，这段对话可以使用这些电脑（发送时生效）"}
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
        // 主运行时不能停用——那是会话自己的工作目录所在。
        const selectable = canToggleComputer(computer)
        const checked = sessionId ? computer.enabled : (pendingSelection ?? []).includes(computer.id)
        const hint = STATE_HINT[state]
        return (
          <label
            key={computer.id}
            className={`flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors ${
              selectable ? "cursor-pointer hover:bg-[hsl(var(--accent))]" : "cursor-default"
            }`}
          >
            <input
              type="checkbox"
              checked={checked}
              disabled={!selectable || toggle.isPending}
              aria-label={`${computer.label} 本次对话可用`}
              onChange={(event) => {
                if (!sessionId) {
                  const current = pendingSelection ?? []
                  onPendingSelectionChange?.(
                    event.target.checked
                      ? [...current, computer.id]
                      : current.filter((id) => id !== computer.id),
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
            {/* 在线只说明它连着后端，不代表这次对话已经能用它。 */}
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

/** 有电脑、没电脑、读取失败三种情况下都必须在：它是唯一的连接入口。 */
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
