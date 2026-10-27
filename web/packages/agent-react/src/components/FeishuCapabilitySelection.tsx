import { useId, useState } from "react"
import { Checkbox, Tabs } from "radix-ui"
import { Check, ChevronDown } from "lucide-react"
import type { ConnectorCapability, ConnectorDomain, ConnectorPermission } from "@blade-hq/agent-client"

export type BusinessCapability = ConnectorCapability
export const capabilityStatus: Record<string, string> = {
  available: "已开通", not_selected: "未开通", permission_required: "应用权限待处理",
  user_auth_required: "待本人确认", app_required: "待连接应用", unsupported: "暂未支持",
  unknown: "待核验", temporarily_unavailable: "暂时不可用",
}
export function selectableCapabilities(capabilities: BusinessCapability[]) {
  return capabilities.filter(item => item.status !== "unsupported" && item.executable === true)
}
export function defaultCapabilities(capabilities: BusinessCapability[]) {
  return selectableCapabilities(capabilities).filter(item => item.approval === "exempt").map(item => item.id)
}

export function FeishuCapabilitySelection({ capabilities, permissions = [], operations = [], domains = [], selected, onChange, disabled = false }: {
  capabilities: BusinessCapability[]
  permissions?: ConnectorPermission[]
  operations?: BusinessCapability[]
  domains?: ConnectorDomain[]
  selected: string[]
  onChange: (ids: string[]) => void
  disabled?: boolean
}) {
  const [tab, setTab] = useState("exempt")
  const choiceID = useId()
  const supported = selectableCapabilities(capabilities)
  const toggle = (ids: string[], checked: boolean) => onChange(checked ? [...new Set([...selected, ...ids])] : selected.filter(id => !ids.includes(id)))
  const panels = [{ id: "exempt", name: "免审能力" }, { id: "review_required", name: "需审核 / 待确认" }]
  const checkedState = (ids: string[]) => ids.every(id => selected.includes(id)) ? true : ids.some(id => selected.includes(id)) ? "indeterminate" as const : false
  const choice = (ids: string[], name: string, id: string) => <Checkbox.Root id={id} aria-label={name} checked={checkedState(ids)} disabled={disabled} onCheckedChange={checked => toggle(ids, checked === true)} className="mt-1 flex size-4 shrink-0 items-center justify-center rounded border border-[color-mix(in_srgb,currentColor_18%,transparent)] data-[state=checked]:bg-blue-600 data-[state=checked]:text-white data-[state=indeterminate]:bg-blue-600 data-[state=indeterminate]:text-white"><Checkbox.Indicator><Check size={12} /></Checkbox.Indicator></Checkbox.Root>
  const groups = (items: BusinessCapability[], sectionName: string) => {
    const grouped = new Map<string, BusinessCapability[]>()
    for (const item of items) {
      const key = item.category || "other"
      grouped.set(key, [...(grouped.get(key) ?? []), item])
    }
    return <div className="grid gap-3 sm:grid-cols-2">{[...grouped].map(([id, group]) => {
      const domain = domains.find(item => item.id === id)
      const name = domain?.name || group[0].category_name || "其他工作能力"
      return <article key={id} className="rounded-xl border border-[color-mix(in_srgb,currentColor_18%,transparent)] p-4">
        <label htmlFor={`${choiceID}-${sectionName}-${id}`} className="flex items-start gap-3">{choice(group.map(item => item.id), `${sectionName}：${name}`, `${choiceID}-${sectionName}-${id}`)}<span><strong className="text-sm font-medium">{name}</strong>{domain?.description && <span className="mt-1 block text-xs opacity-70">{domain.description}</span>}<span className="mt-1 block text-xs opacity-70">{group.length} 项能力 · {group.filter(item => selected.includes(item.id)).length} 项已选</span></span></label>
        <details className="mt-3 text-xs">
          <summary className="flex cursor-pointer items-center gap-1 opacity-70">查看具体操作与权限<ChevronDown size={13} /></summary>
          <div className="mt-3 space-y-4">{group.map(item => <div key={item.id} className="space-y-1 border-t border-[color-mix(in_srgb,currentColor_18%,transparent)] pt-3">
            <label htmlFor={`${choiceID}-${item.id}`} className="flex items-start gap-2">{choice([item.id], item.name, `${choiceID}-${item.id}`)}<span>{item.name}<span className="ml-2 opacity-70">{capabilityStatus[item.status] ?? "待核验"}</span></span></label>
            <p>{item.description}</p><p className="opacity-70">{item.identity === "bot" ? "机器人身份" : "本人身份"}</p>
            {operations.filter(operation => operation.capability_id === item.id).map(operation => <p key={operation.id}>可执行操作：{operation.name} · {capabilityStatus[operation.status] ?? "待核验"}</p>)}
            {item.reason && <p>{item.reason}</p>}{item.next_action && <p>下一步：{item.next_action}{item.actor ? `（${item.actor}）` : ""}</p>}
            {item.limitations.map(text => <p key={text} className="opacity-70">{text}</p>)}
            <details><summary className="cursor-pointer opacity-70">原生权限与核验依据</summary><div className="space-y-2 pt-2">
              {item.scopes.map(scope => {
                const permission = permissions.find(value => value.scope === scope && value.identity === item.identity)
                return <p key={scope}>{permission?.name ?? "飞书权限"} · <code className="break-all">{scope}</code>{permission?.description && <span className="block">{permission.description}</span>}{permission?.approval && <span className="block">{permission.approval}</span>}</p>
              })}
              <p>审核依据：{item.approval_evidence || "以飞书与企业审核结果为准，尚未确认为免审"}</p>
              <p>核验依据：{item.evidence === "platform_scope_query" ? "飞书应用权限查询" : item.evidence === "effective_user_grant" ? "本人实际授权" : "以当前平台核验结果为准"}</p>
            </div></details>
          </div>)}</div>
        </details>
      </article>
    })}</div>
  }
  return <div className="space-y-4">
    <Tabs.Root value={tab} onValueChange={setTab}>
      <Tabs.List aria-label="能力审核要求" className="flex gap-5 border-b border-[color-mix(in_srgb,currentColor_18%,transparent)] text-sm">
        {panels.map(panel => <Tabs.Trigger key={panel.id} value={panel.id} className="border-b-2 border-transparent py-3 data-[state=active]:border-blue-600 data-[state=active]:text-blue-600">{panel.name} · {supported.filter(item => panel.id === "exempt" ? item.approval === "exempt" : item.approval !== "exempt").length}</Tabs.Trigger>)}
      </Tabs.List>
      {panels.map(panel => {
        const items = supported.filter(item => panel.id === "exempt" ? item.approval === "exempt" : item.approval !== "exempt")
        const review = items.filter(item => item.approval === "review_required")
        const unknown = items.filter(item => item.approval !== "review_required")
        return <Tabs.Content key={panel.id} value={panel.id} className="space-y-4 pt-4">
          <p className="text-xs opacity-70">{panel.id === "exempt" ? "默认选择可执行的免审操作，可按工作分类调整。免审仍需你确认授权，并受数据范围限制。" : "默认不选。审核要求不明确的项目由飞书确认；未完成不会影响其他已开通能力。"}</p>
          {panel.id === "exempt" ? <>{items.length > 0 && <label htmlFor={`${choiceID}-all-exempt`} className="flex items-center gap-2 text-xs">{choice(items.map(item => item.id), "全选免审能力", `${choiceID}-all-exempt`)}全选免审能力</label>}{groups(items, panel.name)}</> : <>
            {review.length > 0 && <div className="space-y-3"><h4 className="text-sm font-medium">需管理员审核</h4>{groups(review, "需审核")}</div>}
            {unknown.length > 0 && <div className="space-y-3"><h4 className="text-sm font-medium">待飞书确认</h4><p className="text-xs opacity-70">尚不能确认免审；将在飞书官方页面确认并开通。</p>{groups(unknown, "待飞书确认")}</div>}
          </>}
          {!items.length && <p className="py-5 text-sm opacity-70">目录中暂无{panel.name}。</p>}
        </Tabs.Content>
      })}
    </Tabs.Root>
    <p className="text-xs opacity-70">仅访问你有权使用的数据。消息默认由机器人发送；新增授权不会改变已有数据范围。</p>
  </div>
}
