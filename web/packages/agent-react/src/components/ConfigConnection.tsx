import type { ReactNode } from "react"
import { ConnectorDetail, type ConnectorDetailOptions, type ConnectorDetailAction } from "./ConnectorDetail"

/** Schema and browser login contents remain supplied by their authenticated host. */
export function ConfigConnection({ detail, status, account, verifiedAt, busy, connection, editDescription = "重新填写访问令牌", onEdit, onDisconnect, onVerify, diagnostics }: {
  detail: ConnectorDetailOptions
  status: string
  account?: string
  verifiedAt?: string
  busy?: boolean
  connection?: ReactNode
  editDescription?: string
  onEdit: () => unknown
  onDisconnect: () => Promise<unknown>
  onVerify?: () => Promise<unknown>
  diagnostics?: ReactNode
}) {
  const connected = status === "connected"
  const attention = status !== "connected" && status !== "disconnected"
  const actions: ConnectorDetailAction[] = [
    ...(connected || attention ? [{ id: "edit", description: editDescription, label: "更换账号", confirmation: { title: "更换账号？", description: "将进入账号连接步骤，完成后助手会使用新账号。使用规则保留。" }, run: onEdit }] : []),
    ...(onVerify ? [{ id: "verify", description: "检查当前账号的连接状态", label: "重新核验", run: onVerify }] : []),
    { id: "diagnostics", description: "诊断信息和最近错误", label: "遇到问题？", page: <div className="space-y-3"><p>账号：{account || "尚未连接"}</p>{verifiedAt && <p>最近验证：{Number.isNaN(Date.parse(verifiedAt)) ? "暂无验证时间" : new Date(verifiedAt).toLocaleString("zh-CN")}</p>}{diagnostics || <p>连接失败时，请检查账号信息、授权范围和服务是否可用。</p>}</div> },
    { id: "help", description: "查看连接和使用说明", label: "使用帮助", page: <p>连接后可在对话中让助手使用此账号。具体操作遵守你设置的使用规则，更换账号后规则保留。</p> },
    ...(connected || attention ? [{ id: "disconnect", description: "助手将无法再使用此账号", label: "断开连接", danger: true, confirmation: { title: `断开${detail.title}？`, description: "断开后，使用此连接的助手将无法访问该账号，使用规则保留。密码或令牌不会在原服务上撤销，需要时请到原服务的设置中处理。" }, run: onDisconnect }] : []),
    ...(detail.actions ?? []),
  ]
  return <ConnectorDetail title={detail.title} icon={detail.icon} account={account || "连接后，助手可以帮你处理相关工作。"} connected={connected} status={attention ? "attention" : connected ? "connected" : "disconnected"} busy={busy} actions={actions}
    notice={attention ? <><p>需要重新连接账号，使用规则会保留。</p><button type="button" className="min-h-10 rounded-lg border px-4" disabled={busy} onClick={() => onEdit()}>重新连接</button></> : undefined}
    connection={!connected ? <div className="rounded-[20px] border border-[color-mix(in_srgb,currentColor_15%,transparent)] p-5"><h3 className="mb-3 text-base font-medium">连接{detail.title}</h3>{connection}</div> : undefined}
    tabs={[{ id: "rules", label: "使用规则", content: detail.rules }]} />
}
