import type { ConnectorCapability, ConnectorDomain, ConnectorPermission } from "@blade-hq/agent-client"

export type BusinessCapability = ConnectorCapability
export const capabilityStatus: Record<string, string> = {
  available: "可使用", not_selected: "尚未开通", permission_required: "待应用开通",
  user_auth_required: "待本人授权", app_required: "待关联应用", unsupported: "暂未支持",
  unknown: "待核验", temporarily_unavailable: "暂时不可用",
}
export function selectableCapabilities(capabilities: BusinessCapability[]) {
  return capabilities.filter(item => item.status !== "unsupported" && item.executable === true && item.id !== "user_send" && !item.scopes.includes("im:message.send_as_user"))
}
export function defaultCapabilities(capabilities: BusinessCapability[]) {
  return selectableCapabilities(capabilities).map(item => item.id)
}

// Permission selection belongs to Feishu's official confirmation page. This
// shared surface remains a readable inventory for BA, PA and embedded hosts.
export function FeishuCapabilitySelection({ capabilities, permissions = [], domains = [] }: {
  capabilities: BusinessCapability[]
  permissions?: ConnectorPermission[]
  operations?: BusinessCapability[]
  domains?: ConnectorDomain[]
  selected: string[]
  onChange: (ids: string[]) => void
  disabled?: boolean
}) {
  const groups = new Map<string, BusinessCapability[]>()
  for (const item of selectableCapabilities(capabilities)) {
    const key = item.category || "other"
    groups.set(key, [...(groups.get(key) ?? []), item])
  }
  return <div className="space-y-4">
    <p className="text-sm">初次连接采用飞书平台默认模板及官方推荐权限。在飞书页面确认，免审和审核要求以所在企业规则为准。</p>
    <p className="text-xs opacity-70">首次可能需要两次扫码：先关联应用，再确认本人授权。部分权限未开通时，已开通权限仍可使用。</p>
    <details className="rounded-xl border border-[color-mix(in_srgb,currentColor_18%,transparent)] p-4 text-sm">
      <summary className="cursor-pointer">查看当前可用的工作能力</summary>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">{[...groups].map(([id, items]) => <section key={id} className="space-y-2">
        <h4 className="font-medium">{domains.find(domain => domain.id === id)?.name || items[0]?.category_name || "其他工作能力"}</h4>
        {items.map(item => <details key={item.id} className="text-xs">
          <summary className="cursor-pointer">{item.name} · {capabilityStatus[item.status] || "待核验"}</summary>
          <p className="mt-1">{item.description}</p>
          {item.reason && <p>{item.reason}</p>}{item.next_action && <p>{item.next_action}</p>}
          <p>{item.identity === "bot" ? "机器人身份" : "本人身份"}</p>
          {item.scopes.map(scope => <p key={scope} className="break-all">{permissions.find(p => p.scope === scope && p.identity === item.identity)?.name || scope}</p>)}
          <p>审核要求以飞书官方页面和企业规则为准。</p>
        </details>)}
      </section>)}</div>
    </details>
  </div>
}
