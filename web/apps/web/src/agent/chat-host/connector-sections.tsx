import type { ConnectorDevicesSectionProps } from "@blade-hq/agent-react/internal"
import { useQuery } from "@tanstack/react-query"
import { Plus } from "lucide-react"
import { getClient } from "../api/client"
import { ACCOUNT_COMPUTERS_QUERY_KEY, ComputerPickerPanel, isDesktopComputer } from "../components/chat/ComputerPickerPanel"
import { useConnectorActions } from "../components/chat/connector-actions"
import { ACCOUNT_PHONES_QUERY_KEY, PhonePickerPanel } from "../components/chat/PhonePickerPanel"

/**
 * 输入框「＋ → 设备」子菜单。
 *
 * 电脑和手机不是连接器：它们是这段对话允许智能体去操作的设备。智能体始终在沙盒里，
 * 勾选的设备叠加在沙盒之上（多选），所以这里的主操作是勾选；添加设备是一次性设置，
 * 退到底部的「添加设备…」。电脑是用户自己的机器，手机是接进沙盒的 adb 设备，
 * 两者的勾选默认值不同，由各自的面板决定。
 */
export function ConnectorDevicesSection({
  sessionId, excludedComputers, onExcludedComputersChange, pendingPhones, onPendingPhonesChange, closePanel,
}: ConnectorDevicesSectionProps) {
  const { onConnectComputer, onAddPhone } = useConnectorActions()
  const computers = useQuery({ queryKey: ACCOUNT_COMPUTERS_QUERY_KEY, queryFn: () => getClient().computers.listAccount() })
  const phones = useQuery({ queryKey: ACCOUNT_PHONES_QUERY_KEY, queryFn: () => getClient().phones.listAccount() })
  const addDevice = onConnectComputer ?? onAddPhone
  const loaded = computers.isSuccess && phones.isSuccess
  const empty = loaded
    && (computers.data?.computers ?? []).filter(isDesktopComputer).length === 0
    && (phones.data?.phones ?? []).length === 0

  return (
    <div className="w-[min(300px,calc(100vw-2rem))] py-0.5">
      <div className="px-3 pt-1 pb-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
        {sessionId ? "本次对话可以操作的设备" : "新对话可以操作的设备（发送时生效）"}
      </div>
      {empty ? (
        <p className="px-3 py-1.5 text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
          还没有添加设备。添加后，智能体可以在你的电脑或手机上操作文件和命令。
        </p>
      ) : (
        <>
          <ComputerPickerPanel sessionId={sessionId} excludedSelection={excludedComputers} onExcludedSelectionChange={onExcludedComputersChange} />
          <PhonePickerPanel sessionId={sessionId} pendingSelection={pendingPhones} onPendingSelectionChange={onPendingPhonesChange} />
        </>
      )}
      {addDevice ? (
        <button
          type="button"
          onClick={() => {
            closePanel()
            addDevice()
          }}
          className="mt-0.5 flex w-full items-center gap-1.5 border-t border-[hsl(var(--border))] px-3 pt-2 pb-1.5 text-left text-[11px] text-[hsl(var(--primary))] outline-none transition-colors hover:bg-[hsl(var(--accent))] focus-visible:bg-[hsl(var(--accent))]"
        >
          <Plus size={12} aria-hidden="true" />
          添加设备…
        </button>
      ) : null}
    </div>
  )
}
