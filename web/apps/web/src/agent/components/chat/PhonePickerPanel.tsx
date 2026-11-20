import { phoneState, sortPhones, type PhoneDevice, type PhoneState } from "@blade-hq/agent-client/internal"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, MonitorSmartphone, Plus, Smartphone } from "lucide-react"
import { getClient } from "../../api/client"
import { useUiStore } from "../../stores/ui-store"

/**
 * 输入框「连接」浮层里的手机分区。
 *
 * 与「连接电脑」并列：电脑是用户自己接进来的机器，手机是用户通过手机连接器接入的设备，
 * 但用户在同一个地方决定"这段对话能用哪些设备"。数据与状态判定都来自 SDK
 * （`client.phones` / `phoneState`），这里只负责排版——判定各写一份必然分叉。
 */

export const ACCOUNT_PHONES_QUERY_KEY = ["phones", "account"] as const

export function sessionPhonesKey(sessionId: string) {
  return ["phones", "session", sessionId] as const
}

const STATE_HINT: Record<PhoneState, string> = {
  enabled: "",
  offline: "离线",
  idle: "",
}

export function PhonePickerPanel({
  sessionId,
  onAddPhone,
  query = "",
  pendingSelection,
  onPendingSelectionChange,
}: {
  sessionId: string | null
  onAddPhone: () => void
  query?: string
  pendingSelection?: string[]
  onPendingSelectionChange?: (ids: string[]) => void
}) {
  const queryClient = useQueryClient()

  const account = useQuery({
    queryKey: ACCOUNT_PHONES_QUERY_KEY,
    queryFn: () => getClient().phones.listAccount(),
  })

  const accountRows = account.data?.phones ?? []

  const hasSessionDevices = Boolean(sessionId) && accountRows.length > 0
  const session = useQuery({
    queryKey: sessionPhonesKey(sessionId ?? ""),
    queryFn: () => getClient().phones.listForSession(sessionId ?? ""),
    enabled: hasSessionDevices,
  })

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      getClient().phones.setEnabled(sessionId ?? "", id, enabled),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: sessionPhonesKey(sessionId ?? "") })
      void queryClient.invalidateQueries({ queryKey: ACCOUNT_PHONES_QUERY_KEY })
      // 右侧「手机」页签的可用性跟着变。
      void queryClient.invalidateQueries({ queryKey: ["phone-available", sessionId ?? ""] })
    },
  })

  const canToggleSession = hasSessionDevices && session.isSuccess
  const phones = sortPhones(canToggleSession ? session.data?.phones ?? [] : accountRows)

  const needle = query.trim().toLowerCase()
  const visible = needle
    ? phones.filter((phone) => phone.label.toLowerCase().includes(needle))
    : phones

  if (account.isPending) {
    return (
      <PanelNote>
        <Loader2 size={12} className="mr-1 inline animate-spin" />
        正在读取…
      </PanelNote>
    )
  }
  if (account.isError && !account.data) {
    return (
      <PanelNote tone="error">
        <span>读取手机列表失败。</span>
        <button
          type="button"
          className="ml-1 underline"
          onClick={() => {
            void queryClient.invalidateQueries({ queryKey: ACCOUNT_PHONES_QUERY_KEY })
            if (sessionId) void queryClient.invalidateQueries({ queryKey: sessionPhonesKey(sessionId) })
          }}
        >
          重试
        </button>
        <AddPhoneButton onAddPhone={onAddPhone} />
      </PanelNote>
    )
  }

  return (
    <div className="py-0.5">
      {visible.length > 0 ? (
        <div className="px-3 pb-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
          {sessionId ? canToggleSession ? "勾选本次对话可以使用的手机" : "暂时无法调整本次对话的手机" : "勾选后，这段对话可以使用这些手机（发送时生效）"}
        </div>
      ) : null}
      {visible.length === 0 ? (
        <PanelNote>
          {needle ? "没有匹配的手机。" : "还没有连接任何手机。"}
          <AddPhoneButton onAddPhone={onAddPhone} />
        </PanelNote>
      ) : null}
      {visible.map((phone) => {
        const state = phoneState(phone)
        const checked = sessionId ? Boolean(phone.enabled) : (pendingSelection ?? []).includes(phone.id)
        const hint = STATE_HINT[state]
        return (
          <label
            key={phone.id}
            className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-[hsl(var(--accent))]"
          >
            <input
              type="checkbox"
              checked={checked}
              disabled={toggle.isPending || (Boolean(sessionId) && !canToggleSession)}
              aria-label={`${phone.label} 本次对话可用`}
              onChange={(event) => {
                if (!sessionId) {
                  const current = pendingSelection ?? []
                  onPendingSelectionChange?.(
                    event.target.checked
                      ? [...current, phone.id]
                      : current.filter((id) => id !== phone.id),
                  )
                  return
                }
                toggle.mutate({ id: phone.id, enabled: event.target.checked })
              }}
              className="size-3 shrink-0 accent-[hsl(var(--primary))]"
            />
            <Smartphone size={13} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-hidden />
            <span className="min-w-0 flex-1 truncate text-[11px]" title={phone.label}>
              {phone.label}
            </span>
            {sessionId && canToggleSession && phone.online ? (
              // 在线才给「显示」：手机没连上时点开会是一个空面板，比没有按钮
              // 更让人困惑。勾选与显示是两件事——勾选决定智能体能不能用它，
              // 显示只是让我自己看一眼屏幕。
              <button
                type="button"
                aria-label={`查看 ${phone.label} 的屏幕`}
                title="在右侧查看手机画面"
                onClick={(event) => {
                  // 按钮在 label 里，不拦下来的话点击会连带切一次复选框。
                  event.preventDefault()
                  event.stopPropagation()
                  useUiStore.getState().revealRightTab("phone", sessionId)
                }}
                className="flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
              >
                <MonitorSmartphone size={11} aria-hidden />
                显示
              </button>
            ) : null}
            <span
              aria-hidden
              className={`size-1.5 shrink-0 rounded-full ${
                phone.online ? "bg-emerald-500" : "bg-[hsl(var(--muted-foreground))]"
              }`}
              title={phone.online ? "在线" : "离线"}
            />
            {hint ? (
              <span className="shrink-0 text-[10px] text-[hsl(var(--muted-foreground))]">{hint}</span>
            ) : null}
          </label>
        )
      })}
      {visible.length > 0 ? <AddPhoneButton onAddPhone={onAddPhone} /> : null}
      {toggle.error ? (
        <div className="px-3 pt-0.5 text-[10px] text-[hsl(var(--destructive))]">没改成功，稍后再试。</div>
      ) : null}
    </div>
  )
}

function AddPhoneButton({ onAddPhone }: { onAddPhone: () => void }) {
  return (
    <button
      type="button"
      onClick={onAddPhone}
      className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
    >
      <Plus size={12} aria-hidden="true" />
      连接手机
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

export type { PhoneDevice }
