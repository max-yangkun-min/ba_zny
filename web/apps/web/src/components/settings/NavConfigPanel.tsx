import { composerEntries, unitEntryVisible, patchUnitEntryVisibility } from "./unit-entry-visibility"
import { useId, useRef, useState, type ComponentProps } from "react"
import type { PackAction, PackManifest, ProfileComponent, UnitPatch } from "@blade-hq/agent-client"
import { ArrowDown, ArrowUp, ChevronDown, Ellipsis, GripVertical, Info, Link2, Lock, MessageSquarePlus, Plus, Rocket, Trash2 } from "lucide-react"
import { useRuntimeFeaturesStore } from "@/agent/stores/runtime-features-store"
import { useAgentAppearance } from "@/agent/api/public-config"
import { buildUnitNavigation, entryRegion, entryTarget, patchUnitNavigation, type UnitNavRow } from "./unit-navigation"
import {
  MAX_NAV_TABS,
  NAV_TAB_ICONS,
  getNavDefaultName,
  isSameOriginLinkUrl,
  isValidLinkTabUrl,
  type NavTabOpenMode,
} from "@/lib/nav-tabs"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { cn } from "@/lib/utils"
import { Button } from "@blade-hq/ui/components/button"
import { Checkbox } from "@blade-hq/ui/components/checkbox"
import { Switch } from "@blade-hq/ui/composites/switch"
import { ToggleGroup, ToggleGroupItem } from "@blade-hq/ui/composites/toggle-group"

export function invalidUnitEntry(component: ProfileComponent): boolean {
  if (component.kind === "action") {
    const action = component.action
    return !component.title.trim() || !action || (action.type === "new_chat" &&
      ([...(action.prompt ?? "")].length > 2000 || Boolean(action.send && !action.prompt?.trim())))
  }
  if (component.kind !== "link") return false
  const url = component.url ?? ""
  return !component.title.trim() || url !== url.trim() || !isValidLinkTabUrl(url) || isSameOriginLinkUrl(url)
}

const badgeDefaults = [
  { id: "sidebar.version", name: "版本号", visible: true, description: "在侧栏显示当前产品版本。" },
  { id: "sidebar.visits", name: "访问统计", visible: false, description: "关闭后只记录，不展示。" },
] as const

const entryInputClass = "min-w-0 w-full truncate rounded-md border border-border bg-background px-2 py-1.5 text-[14px] leading-5 text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"

function EntryVisibilitySwitch(props: Pick<ComponentProps<typeof Switch>, "aria-label" | "checked" | "onCheckedChange" | "disabled">) {
  return <Switch
    {...props}
    className="relative h-5 w-9 shrink-0 rounded-full bg-swf-border-strong transition-colors data-[state=checked]:bg-primary"
    thumbClassName="absolute left-0.5 top-0.5 block h-4 w-4 rounded-full bg-primary-foreground transition-[left] data-[state=checked]:left-[18px] dark:data-[state=unchecked]:bg-foreground"
  />
}

export function NavConfigPanel({ settings, busy, update }: {
  settings: PackManifest
  busy: boolean
  update: (patch: UnitPatch) => void
}) {
  const hubEnabled = useRuntimeFeaturesStore((state) => state.hubEnabled)
  const asrEnabled = useRuntimeFeaturesStore((state) => state.asrEnabled)
  const { softwareFactoryTitle } = useAgentAppearance()
  const rows = buildUnitNavigation(settings)
  const dragging = useRef<string | null>(null)
  const invalidEntries = settings.components?.some(invalidUnitEntry)
  const atTabLimit = rows.filter((row) => row.id !== "nav.store").length >= MAX_NAV_TABS

  const saveRows = (next: UnitNavRow[], moved?: Set<string>) => update(patchUnitNavigation(next, settings, moved))
  const patchRow = (id: string, patch: Partial<Omit<UnitNavRow, "def">>) =>
    saveRows(rows.map((row) => row.id === id ? { ...row, ...patch } : row))
  const moveRow = (from: number, to: number) => {
    if (from < 0 || to < 0 || to >= rows.length || from === to) return
    const next = [...rows]
    const [row] = next.splice(from, 1)
    next.splice(to, 0, row)
    saveRows(next, new Set([row.id]))
  }
  const reset = () => {
    const ids = new Set<string>([...rows.map((row) => row.id), ...badgeDefaults.map((badge) => badge.id)])
    const custom = new Set((settings.components ?? []).filter((c) => {
      const region = entryRegion(c, settings.layout)
      return region === "nav" || (region === "composer.more" && c.kind === "action")
    }).map((c) => c.id))
    for (const id of custom) ids.add(id)
    update({
      layout: (settings.layout ?? []).filter((op) => !ids.has(op.target || op.component || "")),
      components: (settings.components ?? []).filter((c) => !custom.has(c.id)),
      locks: { ...settings.locks, hidden: (settings.locks?.hidden ?? []).filter((id) => !ids.has(id)) },
    })
  }

  return (
    <div className="@container/entries min-w-0 space-y-4 text-[14px] leading-5">
      <fieldset disabled={busy} className="min-w-0 rounded-lg border border-border">
        <div className="flex items-center justify-between gap-3 border-b px-4 py-3">
          <h3 className="font-semibold">左侧导航</h3>
          <Button type="button" variant="outline" className="text-[14px]" onClick={reset}>恢复默认</Button>
        </div>
        <div className="flex items-center gap-2 border-b px-3 py-2 sm:px-4">
          <span className="grid size-8 place-items-center rounded-md bg-muted text-foreground"><MessageSquarePlus size={16} /></span>
          <span className="text-[14px] leading-5 font-medium">对话</span>
          <span className="flex items-center gap-1 text-[12px] leading-4 text-muted-foreground"><Lock size={10} />必选</span>
        </div>
        {rows.map((row, index) => row.readOnly ? (
          <div key={row.id} className="truncate border-b px-4 py-3 text-[14px] leading-5" title={row.name}>{row.name}</div>
        ) : (
          <div key={row.id} onDragOver={(event) => {
            if (dragging.current) event.preventDefault()
          }} onDrop={(event) => {
            if (!dragging.current) return
            event.preventDefault()
            moveRow(rows.findIndex((item) => item.id === dragging.current), index)
            dragging.current = null
          }}>
            <NavTabRow
              row={row}
              defaultName={row.def ? getNavDefaultName(row.def, softwareFactoryTitle) : undefined}
              note={row.def?.requires === "hub" && !hubEnabled ? "当前环境未接入能力中心" : undefined}
              isFirst={index === 0}
              isLast={index === rows.length - 1}
              onPatch={(patch) => patchRow(row.id, patch)}
              onMove={(delta) => moveRow(index, index + delta)}
              onDrag={(id) => { dragging.current = id }}
              onDelete={row.def ? undefined : () => saveRows(rows.filter((item) => item.id !== row.id))}
            />
          </div>
        ))}
        <div className="space-y-3 px-4 py-3">
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" className="text-[14px]" disabled={atTabLimit} onClick={() => saveRows([
              ...rows, { def: null, id: newEntryId("link"), visible: true, locked: false,
                positioned: true, name: "", icon: "link", openMode: "window", url: "" },
            ])}><Plus size={14} />添加外链</Button>
            <Button type="button" variant="outline" className="text-[14px]" disabled={atTabLimit} onClick={() => saveRows([
              ...rows, { def: null, id: newEntryId("shortcut"), visible: true, locked: false,
                positioned: true, name: "", icon: "rocket", openMode: "panel", url: "", action: { type: "new_chat" } },
            ])}><Plus size={14} />添加导航快捷按钮</Button>
          </div>
          {atTabLimit && <p className="text-[12px] leading-4 text-muted-foreground">最多配置 {MAX_NAV_TABS} 个导航入口。</p>}

          <p className="flex items-start gap-2 text-[12px] leading-4 text-muted-foreground">
            <Info size={14} className="shrink-0" />
            名字、图标、外链和快捷按钮对所有皮肤生效。关闭的入口对全单位隐藏。外链只在新标签页打开，支持 {"{HOST}"} 占位符。小程序入口见「小程序」页签。
          </p>
        </div>
      </fieldset>
      <ComposerShortcuts settings={settings} busy={busy} update={update} />
      <fieldset disabled={busy} className="space-y-3 rounded-lg border border-border p-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="font-semibold">对话分组</h3>
            <p className="text-xs text-muted-foreground">关闭后隐藏工作空间入口、对话分支和历史回溯，已有对话仍可打开。</p>
          </div>
          <EntryVisibilitySwitch aria-label="对话分组" checked={unitEntryVisible(settings, "chat.groups", true)}
            onCheckedChange={(checked) => update(patchUnitEntryVisibility(settings, "chat.groups", checked, true))} />
        </div>
      </fieldset>
      <fieldset disabled={busy} className="min-w-0 rounded-lg border border-border">
        <h3 className="border-b px-4 py-3 font-semibold">输入框</h3>
        {composerEntries.map(({ id, name, region }) => (
          <div key={id} className="flex items-center justify-between gap-3 border-b px-4 py-3 last:border-b-0">
            <span className="min-w-0">
              <span className="block">{name}</span>
              {id === "composer.voice" && !asrEnabled && <span className="block text-[13px] text-muted-foreground">尚未配置语音识别，在「语音输入」里配置后才会显示</span>}
            </span>
            <EntryVisibilitySwitch aria-label={`显示${name}`} checked={unitEntryVisible(settings, id, true, region)}
              onCheckedChange={(checked) => update(patchUnitEntryVisibility(settings, id, checked, true))} />
          </div>
        ))}
      </fieldset>
      {invalidEntries && <output className="block text-[14px] leading-5 text-destructive">
        请为外链和快捷按钮填写名称。外链须为非本站的 HTTP 或 HTTPS 地址，直接发送的快捷按钮须填写内容。
      </output>}
      <fieldset disabled={busy} className="min-w-0 rounded-lg border border-border">
        <h3 className="border-b px-4 py-3 font-semibold">侧栏角标</h3>
        {badgeDefaults.map(({ id, name, visible, description }) => (
          <div key={id} className="flex items-center justify-between gap-3 border-b px-4 py-3 last:border-b-0">
            <p className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
              <span className="font-medium">{name}</span>
              <span className="text-[12px] leading-4 text-muted-foreground">{description}</span>
            </p>
            <EntryVisibilitySwitch aria-label={name} checked={unitEntryVisible(settings, id, visible)}
              onCheckedChange={(checked) => update(patchUnitEntryVisibility(settings, id, checked, visible))} />
          </div>
        ))}
      </fieldset>
      <fieldset disabled={busy} className="min-w-0 rounded-lg border border-border px-4 py-3">
        <label className="flex flex-wrap items-center justify-between gap-3">
          <span className="font-medium">技能页来源</span>
          <select
            value={settings.skills_market_and_mine ? "market-and-mine" : "all"}
            onChange={(event) => update({ skills_market_and_mine: event.target.value === "market-and-mine" })}
            className="rounded-md border border-border bg-background px-2 py-1.5 text-sm"
          >
            <option value="all">全部来源</option>
            <option value="market-and-mine">只显示市场和我的</option>
          </select>
        </label>
      </fieldset>
    </div>
  )
}

function NavTabRow({
  row,
  defaultName,
  note,
  isFirst,
  isLast,
  onPatch,
  onMove,
  onDelete,
  onDrag,
}: {
  row: UnitNavRow
  defaultName?: string
  note?: string
  isFirst: boolean
  isLast: boolean
  onPatch: (patch: Partial<Omit<UnitNavRow, "def">>) => void
  onMove: (delta: -1 | 1) => void
  onDrag: (id: string | null) => void
  onDelete?: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const Icon = (row.icon && NAV_TAB_ICONS[row.icon]) || row.def?.defaultIcon || (row.action ? Rocket : Link2)
  const name = row.name.trim() || defaultName || (row.action ? "导航快捷按钮" : "外链")
  const original = defaultName && row.name.trim() && row.name.trim() !== defaultName ? `原名：${defaultName}` : ""
  const kind = row.def ? "内置" : row.action ? "快捷按钮" : "外链"
  const hasDetails = Boolean(row.action || (row.def && row.def.id !== "store"))
  const description = row.def
    ? [row.def.description, note].filter(Boolean).join(" · ")
    : row.action ? shortcutSummary(row.action) : ""
  return (
    <div className="border-b border-border px-3 py-2 sm:px-4">
      <div className="grid min-h-12 grid-cols-[1.5rem_2rem_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 @min-[40rem]/entries:grid-cols-[1.5rem_2rem_minmax(8rem,1fr)_4.5rem_minmax(0,1.35fr)_6.5rem] @min-[40rem]/entries:gap-x-3">
        <div className="group/reorder relative grid size-6 place-items-center">
          <span title="拖动排序" draggable onDragStart={(event) => {
            onDrag(row.id)
            event.dataTransfer.effectAllowed = "move"
            event.dataTransfer.setData("text/plain", row.id)
          }} onDragEnd={() => onDrag(null)} className="cursor-grab text-muted-foreground group-focus-within/reorder:invisible [@media(hover:none)]:invisible">
            <GripVertical size={16} aria-hidden="true" />
          </span>
          <div className="pointer-events-none absolute inset-x-0 top-1/2 flex -translate-y-1/2 flex-col opacity-0 focus-within:pointer-events-auto focus-within:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
            <Button type="button" variant="ghost" size="icon-xs" aria-label={`上移「${name}」`} disabled={isFirst} onClick={() => onMove(-1)}><ArrowUp /></Button>
            <Button type="button" variant="ghost" size="icon-xs" aria-label={`下移「${name}」`} disabled={isLast} onClick={() => onMove(1)}><ArrowDown /></Button>
          </div>
        </div>
        <EntryIconPicker name={name} Icon={Icon} icon={row.icon} onChange={(icon) => onPatch({ icon })} />
        <div className="min-w-0 @min-[50rem]/entries:flex @min-[50rem]/entries:items-center @min-[50rem]/entries:gap-2">
          <input
            aria-label={row.action ? "导航快捷按钮名称" : `${name}名称`}
            title={name}
            value={row.name}
            onChange={(event) => onPatch({ name: event.target.value })}
            placeholder={defaultName ?? "名称（必填）"}
            maxLength={32}
            className={cn(entryInputClass, defaultName && "placeholder:text-foreground placeholder:opacity-100")}
          />
          {original && <p className="truncate px-2 pt-0.5 text-[12px] leading-4 text-muted-foreground @min-[50rem]/entries:max-w-[48%] @min-[50rem]/entries:shrink-0 @min-[50rem]/entries:p-0" title={original}>{original}</p>}
        </div>
        <div className="col-span-2 col-start-3 row-start-2 flex min-w-0 items-center gap-2 @min-[40rem]/entries:contents">
          <span className="shrink-0 whitespace-nowrap text-[12px] leading-4 text-muted-foreground">{kind}</span>
          {kind === "外链" ? <input
            aria-label={`${name}网址`}
            title={row.url}
            value={row.url}
            onChange={(event) => onPatch({ url: event.target.value })}
            onBlur={(event) => onPatch({ url: event.target.value.trim() })}
            placeholder="填写网址（新开标签）"
            maxLength={2048}
            className={cn(entryInputClass, row.url.trim() && (!isValidLinkTabUrl(row.url) || isSameOriginLinkUrl(row.url)) && "border-destructive")}
          /> : <p className="min-w-0 truncate text-[12px] leading-4 text-muted-foreground" title={description}>{description}</p>}
        </div>
        <div className="col-start-4 row-start-1 grid grid-cols-[2.25rem_1.5rem_1.5rem] items-center gap-1.5 @min-[40rem]/entries:col-auto @min-[40rem]/entries:row-auto">
          <EntryVisibilitySwitch
            checked={row.visible}
            aria-label={`${name}显隐`}
            onCheckedChange={(visible) => onPatch({ visible, locked: !visible, positioned: true })}
          />
          {hasDetails && <EntryDetailsButton name={name} controls={detailsId} expanded={expanded} onClick={() => setExpanded(!expanded)} edit={Boolean(row.action)} />}
          {onDelete && <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={`删除「${name}」`}
            title={`删除「${name}」`}
            onClick={onDelete}
            className="col-start-3 text-muted-foreground hover:bg-swf-danger-soft hover:text-swf-danger"
          ><Trash2 className="size-3.5" /></Button>}
        </div>
      </div>
      {hasDetails && <div id={detailsId} hidden={!expanded} className="mt-2 min-w-0 border-t border-border pt-2">
        {expanded && (row.action ? <ShortcutFields action={row.action} onChange={(action) => onPatch({ action })} /> : (
          <div className="flex flex-wrap items-center gap-3">
            <span>打开方式</span>
            <ToggleGroup
              type="single"
              aria-label={`${name}打开方式`}
              value={row.openMode}
              onValueChange={(value) => value && onPatch({ openMode: value as NavTabOpenMode })}
              className="inline-flex rounded-md bg-muted p-0.5"
            >
              {([{ id: "panel", label: "右侧打开" }, { id: "window", label: "新开标签" }] as const).map((mode) => (
                <ToggleGroupItem key={mode.id} value={mode.id} className="rounded px-2.5 py-1.5 text-[14px] leading-5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=on]:bg-background data-[state=on]:font-medium data-[state=on]:text-foreground">
                  {mode.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>
        ))}
      </div>}
    </div>
  )
}

function EntryDetailsButton({ name, controls, expanded, onClick, edit }: {
  name: string
  controls: string
  expanded: boolean
  onClick: () => void
  edit: boolean
}) {
  const label = edit ? "编辑" : "更多设置"
  const Icon = edit || expanded ? ChevronDown : Ellipsis
  return <Button
    type="button"
    variant="ghost"
    size="icon-xs"
    title={label}
    aria-label={`${label}「${name}」`}
    aria-expanded={expanded}
    aria-controls={controls}
    onClick={onClick}
    className="text-foreground"
  ><Icon className={cn("size-3.5", edit && expanded && "rotate-180")} /></Button>
}

function shortcutSummary(action: PackAction): string {
  if (action.type !== "new_chat") return "打开指定页面"
  return action.prompt?.trim() ? "新建对话并预填内容" : "新建对话"
}

function newEntryId(kind: "link" | "shortcut"): string {
  return `unit.${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`
}

const iconLabels: Record<string, string> = {
  code: "代码", calendar: "日程", sparkles: "星光", folder: "文件夹", book: "书本", grid: "网格",
  store: "商店", wrench: "工具", database: "数据", file: "文档", chart: "图表", users: "成员",
  globe: "地球", rocket: "火箭", briefcase: "公文包", link: "链接",
}

function EntryIconPicker({ name, Icon, icon, onChange }: {
  name: string
  Icon: typeof Link2
  icon: string
  onChange: (icon: string) => void
}) {
  return (
      <Popover>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`更换「${name}」图标`}
            title="更换图标"
            className="rounded-md border-border bg-muted text-foreground"
          >
            <Icon size={15} />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-auto p-2">
          <div className="grid grid-cols-5 gap-1">
            {Object.entries(NAV_TAB_ICONS).map(([iconId, IconOption]) => (
              <Button
                key={iconId}
                type="button"
                variant="ghost"
                size="icon"
                aria-label={iconLabels[iconId] ?? iconId}
                title={iconLabels[iconId] ?? iconId}
                aria-pressed={iconId === icon}
                onClick={() => onChange(iconId)}
                className={cn(
                  "rounded-md",
                  iconId === icon && "bg-accent",
                )}
              >
                <IconOption size={15} />
              </Button>
            ))}
          </div>
        </PopoverContent>
      </Popover>
  )
}

function ShortcutFields({ action, onChange }: { action: PackAction; onChange: (action: PackAction) => void }) {
  const sendId = useId()
  if (action.type !== "new_chat") {
    return <p className="mt-2 text-[12px] leading-4 text-muted-foreground">打开指定页面</p>
  }
  return <div className="grid max-w-2xl gap-2">
    <textarea aria-label="快捷按钮内容" placeholder="预填到新对话的内容" value={action.prompt ?? ""}
      maxLength={2000} className="min-h-16 w-full rounded-md border border-border bg-background px-2 py-1.5 text-[14px] leading-5 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"
      onChange={(event) => onChange({ ...action, prompt: event.target.value })} />
    <div className="flex items-center gap-2 text-[14px] leading-5">
      <Checkbox id={sendId} checked={Boolean(action.send)} onCheckedChange={(checked) => onChange({ ...action, send: checked === true })} />
      <label htmlFor={sendId}>点击后直接发送</label>
    </div>
  </div>
}

function ComposerShortcuts({ settings, busy, update }: {
  settings: PackManifest
  busy: boolean
  update: (patch: UnitPatch) => void
}) {
  const [expandedShortcut, setExpandedShortcut] = useState<string | null>(null)
  const detailsPrefix = useId()
  const components = settings.components ?? []
  const layout = settings.layout ?? []
  const region = "composer.more"
  const shortcuts = components.filter((c): c is ProfileComponent & { action: PackAction } =>
    c.kind === "action" && Boolean(c.action) && entryRegion(c, layout) === region)
  const change = (component: ProfileComponent, patch: Partial<ProfileComponent>) => {
    const nextLayout = layout.flatMap((op) => {
      if (op.op !== "set" || entryTarget(op) !== component.id) return [op]
      const next = { ...op }
      if ("title" in patch) next.title = undefined
      if ("icon" in patch) next.icon = undefined
      return next.title !== undefined || next.icon ? [next] : []
    })
    update({ components: components.map((c) => c.id === component.id ? { ...c, ...patch } : c), layout: nextLayout })
  }
  return <fieldset disabled={busy} className="min-w-0 rounded-lg border border-border">
    <div className="border-b px-4 py-3">
      <h3 className="font-semibold">输入框快捷操作</h3>
      <p className="text-xs text-muted-foreground">显示在输入框「＋」菜单底部。</p>
    </div>
    {shortcuts.length === 0 && <p className="border-b px-4 py-3 text-[14px] leading-5 text-muted-foreground">还没有快捷按钮，可以在这里添加常用操作。</p>}
    {shortcuts.map((c) => {
      const ops = layout.filter((op) => entryTarget(op) === c.id)
      const title = ops.findLast((op) => op.op === "set" && op.title !== undefined)?.title ?? c.title
      const icon = ops.findLast((op) => op.op === "set" && op.icon)?.icon ?? c.icon ?? ""
      const position = ops.findLast((op) => op.op !== "set")
      const visible = Boolean(position && position.op !== "hide" && !settings.locks?.hidden?.includes(c.id))
      const setVisible = (checked: boolean) => {
        const hidden = (settings.locks?.hidden ?? []).filter((id) => id !== c.id)
        if (!checked) hidden.push(c.id)
        const nextLayout = checked ? layout.filter((op) => entryTarget(op) !== c.id || op.op !== "hide") : [...layout]
        if (checked && !nextLayout.some((op) => entryTarget(op) === c.id && op.op !== "set")) {
          nextLayout.push({ op: "add", region, component: c.id })
        }
        update({ layout: nextLayout, locks: { ...settings.locks, hidden } })
      }
      const name = title.trim() || "快捷按钮"
      const expanded = expandedShortcut === c.id
      const detailsId = `${detailsPrefix}-${c.id}`
      const summary = shortcutSummary(c.action)
      return <div key={c.id} className="border-b px-3 py-2 sm:px-4">
        <div className="grid grid-cols-[2rem_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 @min-[40rem]/entries:grid-cols-[2rem_minmax(8rem,1fr)_minmax(0,2fr)_6.5rem] @min-[40rem]/entries:gap-x-3">
          <EntryIconPicker name={name} Icon={NAV_TAB_ICONS[icon] ?? Rocket} icon={icon} onChange={(next) => change(c, { icon: next })} />
          <input aria-label="快捷按钮名称" placeholder="名称（必填）" value={title} maxLength={32}
            title={name} className={entryInputClass}
            onChange={(event) => change(c, { title: event.target.value })} />
          <p title={summary} className="col-span-2 col-start-2 row-start-2 truncate text-[12px] leading-4 text-muted-foreground @min-[40rem]/entries:col-auto @min-[40rem]/entries:row-auto">{summary}</p>
          <div className="col-start-3 row-start-1 grid grid-cols-[2.25rem_1.5rem_1.5rem] items-center gap-1.5 @min-[40rem]/entries:col-auto @min-[40rem]/entries:row-auto">
            <EntryVisibilitySwitch aria-label={`${name}显隐`} checked={visible} onCheckedChange={setVisible} />
            <EntryDetailsButton name={name} controls={detailsId} expanded={expanded} onClick={() => setExpandedShortcut(expanded ? null : c.id)} edit />
            <Button type="button" variant="ghost" size="icon-xs" aria-label={`删除「${name}」`} title={`删除「${name}」`} className="text-muted-foreground hover:bg-swf-danger-soft hover:text-swf-danger" onClick={() => update({
              components: components.filter((item) => item.id !== c.id),
              layout: layout.flatMap((op) => entryTarget(op) === c.id ? [] : [op.after === c.id ? { ...op, after: undefined } : op]),
              locks: { ...settings.locks, hidden: (settings.locks?.hidden ?? []).filter((id) => id !== c.id) },
            })}><Trash2 className="size-3.5" /></Button>
          </div>
        </div>
        <div id={detailsId} hidden={!expanded} className="mt-2 min-w-0 border-t border-border pt-2">
          {expanded && <ShortcutFields action={c.action} onChange={(action) => change(c, { action })} />}
        </div>
      </div>
    })}
    <div className="px-4 py-3">
      <Button type="button" variant="outline" className="text-[14px]" onClick={() => {
        const id = newEntryId("shortcut")
        update({
          components: [...components, { id, kind: "action", title: "", icon: "rocket", regions: [region], action: { type: "new_chat" } }],
          layout: [...layout, { op: "add", region, component: id }],
        })
      }}><Plus size={14} />添加快捷按钮</Button>
    </div>
  </fieldset>
}
