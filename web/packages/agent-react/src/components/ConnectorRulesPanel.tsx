import type { ConnectorRules, ConnectorRuleValue } from "@blade-hq/agent-client"
import { ToggleGroup, ToggleGroupItem } from "@blade-hq/ui/composites/toggle-group"
import { useEffect, useRef, useState } from "react"

const tones: Record<ConnectorRuleValue, string> = {
 allow: "var(--settings-success, #9cd3b3)",
 ask: "var(--settings-warn, #ddb37d)",
 off: "var(--settings-danger, #f0a0a6)",
}
const choices: Array<{value: ConnectorRuleValue; label: string}> = [
  {value: "allow", label: "放行"}, {value: "ask", label: "问我"}, {value: "off", label: "关"},
]

function categoryLabel(group: ConnectorRules["groups"][number]) {
 // BA's message aliases and the SW message directory describe the same business category.
 return group.id.startsWith("feishu:") && ["im", "messages"].includes(group.category ?? "") ? "消息与群组" : group.category_name || group.category || ""
}

const feishuEffects: Record<string, { label: string; description: string }> = {
 read: { label: "查看", description: "只读取，不改动任何内容" },
 send: { label: "发送", description: "以机器人身份对外发送，发出后无法撤回" },
 write: { label: "创建和修改", description: "新建或修改内容" },
 delete: { label: "删除", description: "删除后可能无法恢复" },
 reactions: { label: "表情回应", description: "给消息加或撤回表情" },
}

/** Hosts supply authenticated SDK reads/writes and their existing theme. */
export function ConnectorRulesPanel({ read, update, onCountChange, refresh = 0, className = "", compact = false }: {
  compact?: boolean
  read: () => Promise<ConnectorRules>
  update: (set: Record<string, ConnectorRuleValue>) => Promise<ConnectorRules>
  onCountChange?: (count: number, operations?: number) => void
  refresh?: number
  className?: string
}) {
  const [view, setView] = useState<ConnectorRules | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [category, setCategory] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)
  const alive = useRef(true)
  const saveVersion = useRef(0)
  const countChanged = useRef(onCountChange)
  countChanged.current = onCountChange
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry and refresh explicitly invalidate the current read.
  useEffect(() => {
    alive.current = true
    let active = true
    const version = saveVersion.current
    const accept = () => active && version === saveVersion.current
    setError("")
    void Promise.resolve().then(read).then(value => { if (accept()) { setView(value); countChanged.current?.(value.groups.length, value.groups.length ? new Set(value.groups.flatMap(group => group.tools)).size : undefined) } }).catch(() => { if (accept()) setError("使用规则暂时无法读取，请重试。") })
    return () => { active = false; alive.current = false }
  }, [read, retry, refresh])
  const save = async (set: Record<string, ConnectorRuleValue>) => {
    // Invalidate reads started before this write and again when it settles:
    // a refresh started during the write may also carry the previous value.
    saveVersion.current++
    setBusy(true); setError("")
    try {
      const value = await update(set)
      saveVersion.current++
      if (alive.current) { setView(value); countChanged.current?.(value.groups.length, value.groups.length ? new Set(value.groups.flatMap(group => group.tools)).size : undefined) }
    } catch { saveVersion.current++; if (alive.current) setError("保存未完成，已保留之前的设置，请重试。") }
    finally { if (alive.current) setBusy(false) }
  }
  const groups = view?.groups ?? []
  // The catalog can split one business category across identifiers (for example reactions and messages).
  const categories = [...new Set(groups.filter(group => group.category).map(categoryLabel))].map(name => [name, name])
  const selectedCategory = category === null && compact ? categories[0]?.[0] ?? "" : categories.some(([id]) => id === category) ? category! : ""
  return <section aria-label="使用规则" aria-busy={busy} className={`connector-rules min-w-0 space-y-3 py-4 text-left ${className}`}>
    <header className="flex flex-wrap items-center gap-3">
      {!compact && <h3 className="text-base font-medium">使用规则</h3>}
      {view && <span className="connector-rule-counts flex flex-wrap gap-3 text-xs">{choices.map(choice => <span key={choice.value} style={{color: tones[choice.value]}}>{choice.label} <b>{groups.filter(group => group.current === choice.value).length}</b></span>)}</span>}
      {groups.length > 0 && <button type="button" className="ml-auto min-h-10 text-xs underline disabled:opacity-50" disabled={busy || groups.every(group => group.current === group.default)} onClick={() => void save(Object.fromEntries(groups.map(group => [group.id, group.default])))}>恢复默认</button>}
    </header>
    {error && <p role="alert" className="text-sm">{error} <button type="button" className="min-h-10 underline" disabled={busy} onClick={() => setRetry(value => value + 1)}>重新加载</button></p>}
    {!view && !error && <output className="block text-sm opacity-70">正在读取使用规则…</output>}
    {view && !groups.length && <p className="text-sm opacity-70">此连接器暂未提供使用规则。</p>}
    {categories.length > 1 && <div className="flex flex-wrap gap-2" aria-label="业务分类">
      {[["", "全部"], ...categories].map(([id, label]) => <button key={id} type="button" aria-pressed={selectedCategory === id} className="min-h-10 rounded-lg border border-[color-mix(in_srgb,currentColor_18%,transparent)] px-3 text-xs aria-pressed:bg-[color-mix(in_srgb,currentColor_12%,transparent)]" onClick={() => setCategory(id)}>{label}</button>)}
    </div>}
    {groups.length > 0 && <div className="settings-surface connector-rules-surface overflow-hidden rounded-[19px] bg-[color-mix(in_srgb,currentColor_4%,transparent)] px-5">{groups.filter(group => !selectedCategory || categoryLabel(group) === selectedCategory).map(group => {
      const effect = group.id.startsWith("feishu:") ? feishuEffects[group.id.split(":").at(-1)!] : undefined
      const label = effect ? `${!selectedCategory && categoryLabel(group) ? `${categoryLabel(group)} · ` : ""}${effect.label}` : group.label
      return <div key={group.id} className="connector-rule-row flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t border-[color-mix(in_srgb,currentColor_12%,transparent)] py-5 first:border-t-0">
      <div className="connector-rule-copy min-w-0 flex-1 basis-40">
        <div className="flex flex-wrap items-center gap-2"><strong className="text-sm font-medium">{label}</strong>
          {group.authorization && <span className="connector-rule-authorization rounded-md border border-[color-mix(in_srgb,currentColor_15%,transparent)] px-1.5 text-[11px] opacity-70">{group.authorization === "authorized" ? "已授权" : group.authorization === "required" ? "用到时授权" : "授权状态待确认"}</span>}
        </div>
        <p className="mt-1 break-words text-xs opacity-70">{effect?.description ?? group.description}</p>
        <details className="mt-1.5 text-xs"><summary className="min-h-8 cursor-pointer py-2"><span className="opacity-70">包含 {group.tools.length} 项操作</span>{group.current !== group.default && <span className="connector-rule-changed ml-2" style={{color:"var(--color-accent, currentColor)"}}>· 已修改，默认为{choices.find(choice => choice.value === group.default)?.label}</span>}</summary><ul className="space-y-1 break-words pl-4">{group.tool_details.map(tool => <li key={tool.name}>{tool.label}<span className="ml-2 break-all opacity-60">{tool.name}</span></li>)}</ul></details>
      </div>
      <ToggleGroup type="single" value={group.current} disabled={busy} aria-label={`${label}使用规则`} className="connector-rule-modes flex shrink-0 rounded-full bg-[color-mix(in_srgb,currentColor_5%,transparent)] p-1" onValueChange={value => { if (value) void save({[group.id]: value as ConnectorRuleValue}) }}>
        {choices.map(choice => <ToggleGroupItem key={choice.value} value={choice.value} aria-label={`${label}：${choice.label}`} style={{color:group.current === choice.value ? tones[choice.value] : undefined}} className="connector-rule-toggle min-h-10 min-w-12 rounded-full px-3 text-xs data-[state=on]:bg-[color-mix(in_srgb,currentColor_10%,transparent)] data-[state=on]:font-semibold data-[state=on]:shadow-sm disabled:opacity-50">{choice.label}</ToggleGroupItem>)}
      </ToggleGroup>
    </div>})}</div>}

    {groups.length > 0 && <p className="text-xs leading-6 opacity-70">规则只决定要不要先问，能不能做由授权决定。</p>}
  </section>
}
