import { useMutation, useQueryClient } from "@tanstack/react-query"
import { BladeApiError, type DeliveryChanges, type MiniappUploadPreview, type SkinHiddenGroup, type SkinUploadPreview, type UnitDelivery, type UnitImportPreview, type UnitOverview, type UnitPatch } from "@blade-hq/agent-client"
import { Button } from "@blade-hq/ui/components/button"
import { Checkbox } from "@blade-hq/ui/components/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@blade-hq/ui/components/dropdown-menu"
import { Switch } from "@blade-hq/ui/components/switch"
import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@blade-hq/ui/components/tabs"
import { ChevronDown, CirclePause, Palette, Puzzle } from "lucide-react"
import { useEffect, useRef, useState, type ComponentType } from "react"
import { toast } from "sonner"
import { OptionSelect } from "@/components/settings/OptionSelect"
import { getClient } from "@/agent/api/client"
import { unitWriteInit } from "@/agent/api/unit-change"
import { queryKeys } from "@/lib/query-keys"
import { useAuthStore } from "@/agent/stores/auth-store"
import { SkinThumbnail } from "@/components/settings/SkinThumbnail"
import { NavConfigPanel, invalidUnitEntry } from "@/components/settings/NavConfigPanel"
import { rightComponentId, rightTabRegistry, workspaceRightTabLabels } from "@/agent/lib/right-tab-registry"
import { useUnitAdminState } from "./unit-admin-state"
import { GripVertical, LayoutGrid, MessageSquare, TriangleAlert } from "lucide-react"
import { UnitHomePanel } from "./UnitHomePanel"
import { NAV_TAB_ICONS } from "@/lib/nav-tabs"
import { copyDefinitions } from "@/agent/lib/pack-copy-definitions"

const errorToastID = "unit-admin-error"

function showError(error: Error) {
  let message = error.message
  if (error instanceof TypeError || (error instanceof BladeApiError && error.status >= 500)) {
    message = "暂时无法完成单位定制操作，请稍后重试。"
  } else if (error instanceof BladeApiError && error.status === 401) {
    message = "登录已失效，请重新登录后重试。"
  } else if (error instanceof BladeApiError && error.status === 403) {
    message = "当前账号没有管理单位定制的权限。"
  }
  toast.error(message, { id: errorToastID })
}

function clearError() {
  toast.dismiss(errorToastID)
}

async function readUnitFile(file: File): Promise<string> {
  if (file.size > 36 * 1024 * 1024) throw new Error("单位定制文件过大")
  try {
    return await file.text()
  } catch {
    throw new Error("无法读取此文件，请重新选择文件")
  }
}

function saveUnitFile(input: UnitDelivery) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(input)], { type: "application/json" }))
  const link = document.createElement("a")
  link.href = url
  link.download = "blade-unit.json"
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

type TabProps = {
  data: UnitOverview
  settings: UnitOverview["settings"]
  busy: boolean
  update: (patch: UnitPatch) => void
  execute: (work: (init: RequestInit) => Promise<unknown>) => Promise<unknown>
  dirty: boolean
}

const tabs: {
  id: string
  label: string
  fields: (keyof UnitPatch)[]
  Panel: ComponentType<TabProps>
}[] = [
  { id: "entries", label: "入口", fields: ["layout", "components", "locks", "skills_market_and_mine"], Panel: NavConfigPanel },
  { id: "home", label: "首页", fields: ["home"], Panel: UnitHomePanel },
  { id: "copy", label: "文案", fields: ["strings"], Panel: CopySettings },
  { id: "styles", label: "皮肤", fields: ["default_style", "locks", "styles"], Panel: StyleSettings },
  { id: "miniapps", label: "小程序", fields: ["miniapps"], Panel: MiniappSettings },
]

export function UnitAdminPanel() {
  const { unit } = getClient().admin
  const query = useUnitAdminState()
  const client = useQueryClient()
  const [draft, setDraft] = useState<{ version: string; values: UnitPatch } | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const { confirm, dialog } = useConfirmDialog()
  const write = useMutation({
    mutationFn: (work: (init: RequestInit) => Promise<unknown>) => work(unitWriteInit()),
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.admin.unit }),
    onSuccess: clearError,
    onError: showError,
  })
  const delivery = useMutation({
    mutationFn: async (file?: File) => {
      if (!file) {
        saveUnitFile(await unit.export())
        clearError()
        return
      }
      const input = await readUnitFile(file)
      const preview = await unit.previewImport(input)
      if (await confirm({ title: "导入单位设置？", description: <ImportChanges preview={preview} />, confirmText: "确认导入" })) {
        await write.mutateAsync((init) => unit.import(input, init))
        setDraft(null)
      }
    },
    onError: showError,
  })
  if (query.isPending) return <p className="text-sm text-muted-foreground">正在加载单位定制…</p>
  if (!query.data) return <div className="space-y-3">
    <p role="alert">暂时无法读取单位定制，请稍后重试。</p>
    <Button variant="outline" onClick={() => void query.refetch()}>重试</Button>
  </div>
  const data = query.data
  const settings = { ...data.settings, ...draft?.values }
  const values = draft?.values ?? {}
  const changed = Object.keys(values) as (keyof UnitPatch)[]
  const previousUnavailable = data.settings.styles?.unavailable ?? []
  const nextUnavailable = settings.styles?.unavailable ?? []
  const changeCount = changed.filter((key) => key !== "styles").length
    + previousUnavailable.filter((name) => !nextUnavailable.includes(name)).length
    + nextUnavailable.filter((name) => !previousUnavailable.includes(name)).length
  const busy = write.isPending || delivery.isPending
  const invalidEntries = settings.components?.some(invalidUnitEntry)
  const fieldChanged = (tab: string, field: keyof UnitPatch) => {
    if (field !== "locks") return changed.includes(field)
    if (tab === "entries") return JSON.stringify(settings.locks?.hidden ?? []) !== JSON.stringify(data.settings.locks?.hidden ?? [])
    return Boolean(settings.locks?.style) !== Boolean(data.settings.locks?.style)
  }
  const stale = draft !== null && draft.version !== data.version
  const update = (patch: UnitPatch) => {
    setDraft((old) => {
      const next = { ...old?.values, ...patch }
      const changedFields = (Object.keys(next) as (keyof UnitPatch)[]).filter((key) => {
        if (key === "components" || key === "layout" || key === "miniapps") return JSON.stringify(next[key] ?? []) !== JSON.stringify(data.settings[key] ?? [])
        if (key === "strings") return JSON.stringify(next.strings ?? {}) !== JSON.stringify(data.settings.strings ?? {})
        if (key === "default_style") return (next.default_style || "full") !== (data.settings.default_style || "full")
        if (key === "locks") return Boolean(next.locks?.style) !== Boolean(data.settings.locks?.style)
          || JSON.stringify(next.locks?.hidden ?? []) !== JSON.stringify(data.settings.locks?.hidden ?? [])
        if (key === "styles") return JSON.stringify(next.styles?.unavailable ?? []) !== JSON.stringify(data.settings.styles?.unavailable ?? [])
        if (key === "skills_market_and_mine") return Boolean(next[key]) !== Boolean(data.settings[key])
        return JSON.stringify(next[key]) !== JSON.stringify(data.settings[key])
      })
      if (!changedFields.length) return null
      return { version: old?.version ?? data.version, values: Object.fromEntries(changedFields.map((key) => [key, next[key]])) }
    })
  }
  return <section className="space-y-6">
    {dialog}
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex items-center gap-3">
          <h2 className="text-xl font-semibold">单位定制</h2>
          <output className={`rounded-full px-2.5 py-1 text-xs font-medium ${data.paused ? "bg-muted text-foreground/80" : "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300"}`}>
            {data.paused ? "已暂停" : "生效中"}
          </output>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
          <label htmlFor="unit-pause" className="flex items-center gap-2 text-sm">
            暂停全部单位定制
            <Switch id="unit-pause" aria-label="暂停全部单位定制" className="data-[state=unchecked]:bg-foreground/25 dark:data-[state=unchecked]:bg-foreground/30" checked={data.paused} disabled={busy || !!draft} onCheckedChange={async (paused) => {
              if (paused && !await confirm({ title: "暂停全部单位定制？", description: "单位设置会保留，成员暂时使用产品默认界面。", confirmText: "暂停" })) return
              write.mutate((init) => paused ? unit.pause(init) : unit.resume(init))
            }} />
          </label>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" disabled={busy || !!draft}>交付工具<ChevronDown aria-hidden="true" /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" aria-label="交付工具" className="w-64 max-w-[calc(100vw-2rem)]">
              <DropdownMenuItem onSelect={() => delivery.mutate(undefined)}>导出单位设置文件</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => fileInput.current?.click()}>导入单位设置文件</DropdownMenuItem>
              <DropdownMenuSeparator />
              <p className="px-2 py-1.5 text-xs leading-relaxed text-foreground/80">用于把一套单位设置搬到另一个部署。产品名称、Logo、色系不在其中。</p>
            </DropdownMenuContent>
          </DropdownMenu>
          <input ref={fileInput} type="file" accept=".json,application/json" className="hidden" aria-label="单位设置文件" onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ""
            if (file) delivery.mutate(file)
          }} />
        </div>
      </div>
      <p className="text-sm leading-relaxed text-foreground/80">决定全单位成员打开 BA 时看到的界面：入口、文案、皮肤、小程序。保存后立即对所有人生效，成员无需刷新。</p>
      {data.paused && <output className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100">
        <CirclePause aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <span>全单位成员当前使用产品默认界面。单位设置已保留，关闭暂停后恢复。</span>
      </output>}
    </div>
    <Tabs defaultValue={tabs[0].id} onValueChange={clearError}>
      <TabsList variant="line" aria-label="单位定制" className="h-auto w-full justify-start gap-2 border-b border-border p-0">
        {tabs.map((tab) => <TabsTrigger key={tab.id} value={tab.id} className="h-auto flex-none rounded-none px-3 py-2 data-[state=active]:text-foreground after:inset-x-0 after:-bottom-px after:h-0.5 after:bg-primary data-[state=active]:after:opacity-100">
          {tab.label}{tab.fields.some((field) => fieldChanged(tab.id, field)) && <span aria-label="有未保存修改" className="size-1.5 shrink-0 rounded-full bg-primary" />}
        </TabsTrigger>)}
      </TabsList>
      {tabs.map(({ id, Panel }) => <TabsContent key={id} value={id} className="mt-4">
        <Panel data={data} settings={settings} busy={busy} update={update} execute={write.mutateAsync} dirty={!!draft} />
      </TabsContent>)}
    </Tabs>
    {data.warnings.length > 0 && <ul aria-label="单位定制提示" className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
      {[...new Set(data.warnings)].map((warning) => <li key={warning}>{warning}</li>)}
    </ul>}
    {draft && <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-3 rounded-t-lg border bg-card p-3 shadow-lg sm:p-4">
      <span className="mr-auto text-sm">{stale ? "单位设置已更新，请放弃未保存的修改后重新编辑。" : `${changeCount} 项未保存修改`}</span>
      <Button variant="outline" disabled={busy} onClick={() => setDraft(null)}>放弃</Button>
      <Button disabled={busy || stale || invalidEntries} onClick={async () => {
        try {
          await write.mutateAsync((init) => unit.patch(values, draft.version, init))
          setDraft(null)
        } catch {
          // The mutation reports the error and preserves the draft.
        }
      }}>保存并生效</Button>
    </div>}
  </section>
}

function ImportChanges({ preview }: { preview: UnitImportPreview }) {
  const groups: [string, DeliveryChanges][] = [
    ["入口", preview.entries], ["文案", preview.copy], ["皮肤", preview.styles], ["小程序设置", preview.miniapps],
  ]
  const rows = groups.flatMap(([label, change]) => [
    change.added.length ? `${label}新增：${change.added.join("、")}` : "",
    change.removed.length ? `${label}移除：${change.removed.join("、")}` : "",
    change.changed.length ? `${label}修改：${change.changed.join("、")}` : "",
  ]).filter(Boolean)
  return <span className="block space-y-1">
    {rows.length === 0 && <span className="block">此文件没有界面设置变更。</span>}
    {preview.miniapp_permissions?.map((app) => <MiniappDetails key={app.name} app={app} />)}
    {[...rows, ...preview.warnings].map((row, i) => <span key={i} className="block break-words">{row}</span>)}
  </span>
}

const appearanceLabels: Record<SkinUploadPreview["appearance"]["theme"], string> = {
  default: "跟随系统外观", military: "军旅风", win98: "Windows 98 风", zny: "智能模型",
}

const hiddenRegionLabels: Record<SkinHiddenGroup["region"], string> = {
  nav: "左侧导航",
  right: "右侧页签",
  composer: "输入框",
  sidebar: "侧栏角标",
}

const rightTabIDs = new Set<string>(rightTabRegistry.map(({ id }) => id))
const workspaceEntryLabels = new Map(Object.entries(workspaceRightTabLabels).map(([tab, label]) => [rightComponentId(tab), label]))

function skinHiddenText(groups: SkinHiddenGroup[]) {
  const seen = new Set<string>()
  const sections = groups.flatMap(({ region, entries }) => {
    const titles = entries.flatMap(({ id, title }) => {
      const name = region === "right" && !rightTabIDs.has(id) ? workspaceEntryLabels.get(id) : title
      if (!name || seen.has(name)) return []
      seen.add(name)
      return [name]
    })
    return titles.length ? [`${hiddenRegionLabels[region]}：${titles.join("、")}`] : []
  })
  return `隐藏入口：${sections.length ? sections.join("；") : "无"}`
}

function SkinImportChanges({ preview }: { preview: SkinUploadPreview }) {
  return <span className="block space-y-2">
    <span className="block">外观：{appearanceLabels[preview.appearance.theme]}</span>
    <span className="block">{skinHiddenText(preview.hidden_groups)}</span>
    {preview.ignored.length > 0 && <span className="block">忽略项：{preview.ignored.join("、")}</span>}
  </span>
}

function StyleSettings({ data, settings, busy, update, execute, dirty }: TabProps) {
  const current = settings.default_style || "full"
  const unavailable = settings.styles?.unavailable ?? []
  const fileInput = useRef<HTMLInputElement>(null)
  const userId = useAuthStore((state) => state.user?.id)
  const { confirm, dialog } = useConfirmDialog()
  const admin = getClient().admin.styles
  const upload = useMutation({
    mutationFn: async (file: File) => {
      const input = await readUnitFile(file)
      const preview = await admin.preview(input)
      if (await confirm({ title: `安装「${preview.title}」？`, description: <SkinImportChanges preview={preview} />, confirmText: "安装" })) {
        await execute((init) => admin.upload(input, init))
      }
    },
    onError: showError,
  })
  const disabled = busy || upload.isPending
  return <div className="space-y-5">
    {dialog}
    <div className="grid gap-3 lg:grid-cols-2">
      <div className="rounded-lg border border-border bg-muted/50 p-4 text-sm">
        <h3 className="mb-1.5 flex items-center gap-2 font-semibold"><Palette className="size-4 shrink-0 text-primary" aria-hidden="true" />皮肤 = 界面长什么样</h3>
        <p className="leading-relaxed text-foreground/80">可以隐藏入口、调整顺序或更换整体外观。入口名称和图标以「入口」里的设置为准。</p>
      </div>
      <div className="rounded-lg border border-border bg-muted/50 p-4 text-sm">
        <h3 className="mb-1.5 flex items-center gap-2 font-semibold"><Puzzle className="size-4 shrink-0 text-primary" aria-hidden="true" />小程序 = 多了什么业务页面</h3>
        <p className="leading-relaxed text-foreground/80">在「小程序」页签管理业务页面。成员更换皮肤后，仍可使用已开放的小程序。</p>
      </div>
    </div>
    <section className="space-y-4 rounded-lg border border-border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">成员使用的皮肤</h3>
        <Button variant="outline" disabled={disabled || !settings.default_style && !settings.locks?.style && !unavailable.length} onClick={() => update({
          ...(settings.default_style && { default_style: "" }),
          ...(settings.locks?.style && { locks: { ...settings.locks, style: false } }),
          ...(unavailable.length > 0 && { styles: { unavailable: [] } }),
        })}>恢复默认</Button>
      </div>
      <div className="grid items-center gap-4 lg:grid-cols-2">
        <fieldset className="min-w-0 space-y-3">
          <legend className="sr-only">皮肤使用方式</legend>
          <label className="flex items-start gap-2.5 text-sm">
            <input type="radio" name="skin-mode" aria-label="给一个默认皮肤，成员可以自己换" className="mt-1 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" checked={!settings.locks?.style} disabled={disabled}
              onChange={() => update({ locks: { ...settings.locks, style: false } })} />
            <span>给一个默认皮肤，成员可以自己换<span className="mt-0.5 block text-xs leading-relaxed text-foreground/80">还没选过皮肤的成员使用默认皮肤。</span></span>
          </label>
          <label className="flex items-start gap-2.5 text-sm">
            <input type="radio" name="skin-mode" aria-label="全单位统一使用一个皮肤" className="mt-1 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" checked={!!settings.locks?.style} disabled={disabled}
              onChange={() => update({ locks: { ...settings.locks, style: true } })} />
            <span>全单位统一使用一个皮肤<span className="mt-0.5 block text-xs leading-relaxed text-foreground/80">统一使用期间，成员无法更换皮肤。</span></span>
          </label>
        </fieldset>
        <div className="min-w-0 space-y-1.5">
          <label htmlFor="unit-selected-skin" className="text-sm font-medium">{settings.locks?.style ? "统一皮肤" : "默认皮肤"}</label>
          <OptionSelect id="unit-selected-skin" className="w-full max-w-xs rounded-md border px-3 py-2" itemClassName="text-sm"
            value={current} disabled={disabled}
            options={data.styles.filter((style) => !unavailable.includes(style.name)).map((style) => ({
              value: style.name, label: <span className="block max-w-56 truncate" title={style.title}>{style.title}</span>,
            }))}
            onValueChange={(default_style) => update({ default_style })} />
        </div>
      </div>
    </section>
    <section className="overflow-hidden rounded-lg border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border p-4 sm:px-5">
        <h3 className="font-semibold">皮肤列表</h3>
        <Button variant="outline" disabled={disabled} onClick={() => fileInput.current?.click()}>上传皮肤</Button>
        <input ref={fileInput} type="file" accept=".json,application/json" className="hidden" aria-label="皮肤包文件" onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ""
          if (file) upload.mutate(file)
        }} />
      </div>
      {data.styles.length === 0 ? <p className="p-4 text-sm text-foreground/80">暂无皮肤，可上传皮肤供成员使用。</p> : <ul className="divide-y divide-border">
        {data.styles.map((style) => {
          const isDefault = style.name === current
          const defaultHint = "默认皮肤始终可选。请先更换默认皮肤。"
          const hidden = skinHiddenText(style.hidden_groups)
          return <li key={style.name} className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2 px-4 py-3 sm:px-5 lg:grid-cols-[auto_minmax(0,1fr)_auto] lg:items-center lg:gap-x-5">
            <div className="w-16 lg:w-24"><SkinThumbnail style={style} userId={userId} /></div>
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2">
                <span className="truncate text-sm font-semibold" title={style.title}>{style.title}</span>
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-foreground/80">{style.source === "style" ? "单位提供" : "内置"}</span>
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-foreground/80 sm:flex-nowrap">
                {style.summary && <p className="max-w-full truncate" title={style.summary}>{style.summary}</p>}
                <span className="shrink-0">{style.in_use} 人在用</span>
              </div>
              <p className="truncate text-xs leading-relaxed text-foreground/80" title={hidden}>{hidden}</p>
            </div>
            <div className="col-start-2 flex items-center gap-3 lg:col-start-auto lg:min-w-32">
              <label htmlFor={`skin-selectable-${style.name}`} className="flex items-center gap-2 text-sm" title={isDefault ? defaultHint : undefined}>
                可选
                <Switch id={`skin-selectable-${style.name}`} aria-label={`${style.title}可选`} aria-description={isDefault ? defaultHint : undefined} checked={!unavailable.includes(style.name)} disabled={disabled || isDefault}
                  className="data-[state=unchecked]:bg-foreground/25 disabled:pointer-events-none dark:data-[state=unchecked]:bg-foreground/30"
                  onCheckedChange={(checked) => update({ styles: { unavailable: checked ? unavailable.filter((name) => name !== style.name) : [...unavailable, style.name].sort() } })} />
              </label>
              {style.source === "style" && <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" aria-label={`移除${style.title}`} disabled={disabled || dirty} onClick={async () => {
                if (!await confirm({ title: `移除「${style.title}」？`, description: "正在使用它的成员会回到单位默认皮肤，对话和数据会保留。", confirmText: "移除" })) return
                try { await execute((init) => admin.remove(style.name, init)) } catch { /* The shared mutation reports the error. */ }
              }}>移除</Button>}
            </div>
          </li>
        })}
      </ul>}
      <p className="border-t border-border px-4 py-3 text-sm text-foreground/80 sm:px-5">关掉「可选」后，成员设置里将隐藏该皮肤，正在使用的成员会回到单位默认皮肤。</p>
    </section>
  </div>
}

const copyGroups = [
  ["home", "首页"], ["factory", "软件工厂"], ["skills", "技能开发"],
  ["chat", "对话"], ["sidebar", "侧栏"],
] as const

function CopySettings({ data, settings, busy, update }: TabProps) {
  const strings = settings.strings ?? {}
  const write = (key: string, value?: string) => {
    const next = { ...strings }
    if (value === undefined) delete next[key]
    else next[key] = value
    update({ strings: next })
  }
  return <div className="space-y-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 space-y-1 text-sm">
        <p>留空使用默认文字。可用 {"{产品名称}"} 显示当前产品名称。</p>
        <p className="text-foreground/80">
          软件工厂和技能开发的场景名称在{data.brand_settings_url
            ? <a href={data.brand_settings_url} target="_blank" rel="noreferrer" className="rounded-sm text-primary underline focus-visible:outline-2 focus-visible:outline-ring">统一配置中心</a>
            : "统一配置中心"}修改。
        </p>
      </div>
      <Button variant="outline" disabled={busy} onClick={() => update({ strings: {} })}>恢复默认</Button>
    </div>
    {copyGroups.map(([prefix, label]) => <section key={prefix} className="rounded-lg border border-border bg-card">
      <h3 className="border-b border-border px-4 py-3 text-sm font-semibold">{label}</h3>
      <div className="divide-y divide-border px-4">
        {Object.entries(copyDefinitions).filter(([key]) => key.startsWith(`${prefix}.`)).map(([key, definition]) => {
          const hidden = strings[key] === ""
          return <div key={key} className="grid min-w-0 items-center gap-x-4 gap-y-2 py-3 text-sm min-[900px]:grid-cols-[14rem_minmax(0,1fr)]">
            <label htmlFor={key} className="font-medium">{definition.label}</label>
            <div className="grid min-w-0 items-center gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,1fr)_auto]">
              <input id={key} value={strings[key] ?? ""} placeholder={definition.text} title={strings[key] || definition.text}
                disabled={busy || hidden} className="h-9 w-full min-w-0 truncate rounded-md border border-muted-foreground/75 bg-background px-3 placeholder:text-foreground/70 focus:text-clip focus-visible:outline-2 focus-visible:outline-ring disabled:border-border disabled:bg-muted disabled:text-foreground/70"
                onChange={(event) => write(key, [...event.target.value].slice(0, 500).join("") || undefined)} />
              {definition.hideable && <label htmlFor={`copy-hide-${key}`} className="flex w-fit items-center gap-2 text-xs text-foreground/80">
                <Checkbox id={`copy-hide-${key}`} aria-label={`隐藏${definition.label}`} checked={hidden} disabled={busy} className="border-muted-foreground"
                  onCheckedChange={(checked) => write(key, checked === true ? "" : undefined)} />
                隐藏这一行
              </label>}
            </div>
          </div>
        })}
      </div>
    </section>)}
    {data.warnings.filter((warning) => warning.includes("文案")).map((warning) =>
      <p key={warning} className="wrap-anywhere text-sm text-swf-warning">{warning}</p>)}
  </div>
}

function miniappTriggerLabel(trigger: string) {
  switch (trigger.replace(/^event:/, "")) {
    case "mail": return "收到邮件时"
    case "discussion": return "有新讨论时"
    default: return "收到业务事件时"
  }
}

function MiniappPermissions({ app }: { app: MiniappUploadPreview }) {
  if (!app.permissions?.length) return null
  const added = new Set(app.added_permissions?.map(({ name }) => name))
  return <span className="block space-y-1 text-xs">
    <span className="block font-medium">「{app.title}」可以</span>
    {app.permissions.map(({ name, label, note }) => <span key={name} className="block">
      {label}{note && `（${note}）`}{added.has(name) && <strong className="ml-2 text-swf-warning">新增</strong>}
    </span>)}
  </span>
}

function MiniappDetails({ app }: { app: MiniappUploadPreview }) {
  const fields = [
    ["入口", [app.nav && "左侧导航", app.right && "右侧页签"].filter(Boolean).join("、")],
    ["助手身份", app.persona ? "已配置" : "未配置"],
    ["保存的数据", app.collections.join("、") || "无"],
    ["自动触发", [...new Set(app.triggers.map(miniappTriggerLabel))].join("、") || "无"],
  ]
  return <span className="block space-y-2 text-sm">
    {app.summary && <span title={app.summary} className="line-clamp-2 wrap-anywhere text-foreground/80 min-[900px]:truncate">{app.summary}</span>}
    <span className="grid gap-x-6 gap-y-1 text-xs min-[900px]:grid-cols-2">
      {fields.map(([label, value]) => <span key={label} className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-medium text-foreground/80">{label}</span>
        <span className="line-clamp-2 wrap-anywhere min-[900px]:truncate" title={value}>{value}</span>
      </span>)}
    </span>
    <MiniappPermissions app={app} />
    {app.previous_http?.map((rule) => <span key={rule.url} className="block break-all text-xs">原访问地址：{rule.methods.join("、")} {rule.url}</span>)}
    {app.previous_http?.length && !app.http?.length ? <span className="block text-xs">不再访问外部地址</span> : null}
    {app.http?.map((rule) => <span key={rule.url} className="block break-all text-xs">访问外部地址：{rule.methods.join("、")} {rule.url}</span>)}
    {app.secrets?.length ? <span className="block text-xs">需要填写 {app.secrets.join("、")}</span> : null}
    {app.has_commands && <span className="block text-xs text-foreground/80">包含会在成员沙盒中执行的命令，仅用于小程序发起的对话。</span>}
    {app.warnings.length > 0 && <span className="block space-y-1 rounded-md bg-swf-warning-soft px-3 py-2 text-xs text-swf-warning">
      {app.warnings.map((warning) => <span key={warning} className="flex min-w-0 items-start gap-2">
        <TriangleAlert size={14} aria-hidden="true" className="shrink-0" />
        <span className="line-clamp-2 wrap-anywhere min-[900px]:truncate" title={warning}>{warning}</span>
      </span>)}
    </span>}
  </span>
}

function MiniappSettings({ data, settings, busy, update, execute, dirty }: TabProps) {
  const input = useRef<HTMLInputElement>(null)
  const [uploading, setUploading] = useState(false)
  const { confirm, dialog } = useConfirmDialog()
  const apps = data.miniapps ?? []
  const byName = new Map(apps.map((app) => [app.name, app]))
  const saved = (settings.miniapps ?? []).filter((app) => byName.has(app.name))
  const names = new Set(saved.map((app) => app.name))
  const ordered = [...saved, ...apps.filter((app) => !names.has(app.name)).map(({ name }) => ({ name, open: false }))]
  const disabled = busy || uploading
  const move = (name: string, target: string) => {
    const from = ordered.findIndex((app) => app.name === name)
    const to = ordered.findIndex((app) => app.name === target)
    if (from < 0 || to < 0 || from === to) return
    const next = [...ordered]
    next.splice(to, 0, ...next.splice(from, 1))
    update({ miniapps: next })
  }
  const install = async (file: File) => {
    setUploading(true)
    try {
      if (!file.name.toLowerCase().endsWith(".zip") || file.size > 8 * 1024 * 1024) throw new Error("请选择不超过 8 MiB 的 ZIP 小程序压缩包")
      const raw = file
      const service = getClient().admin.miniapps
      const app = await service.preview(raw)
      if (await confirm({ title: `${byName.has(app.name) ? "更新" : "安装"}「${app.title}」？`, description: <MiniappDetails app={app} />, confirmText: "确认安装" })) {
        await execute((init) => service.upload(raw, init))
      }
    } catch (error) {
      showError(error instanceof Error ? error : new Error("暂时无法安装小程序"))
    } finally {
      setUploading(false)
    }
  }
  return <div className="space-y-4">
    {dialog}
    <div className="grid gap-3 min-[900px]:grid-cols-2">
      <section className="flex items-start gap-3 rounded-lg border border-border bg-card p-4">
        <LayoutGrid size={18} aria-hidden="true" className="mt-0.5 shrink-0 text-primary" />
        <div className="space-y-1">
          <h3 className="text-sm font-semibold">小程序只做加法</h3>
          <p className="text-sm text-foreground/80">小程序可在左侧导航或对话右侧增加业务页面，也可以保存自己的数据。小程序可通过服务器访问安装时声明的单位系统，密钥由管理员填写。</p>
        </div>
      </section>
      <section className="flex items-start gap-3 rounded-lg border border-border bg-card p-4">
        <MessageSquare size={18} aria-hidden="true" className="mt-0.5 shrink-0 text-primary" />
        <div className="space-y-1">
          <h3 className="text-sm font-semibold">助手身份只在小程序里生效</h3>
          <p className="text-sm text-foreground/80">从小程序发起的对话会使用该小程序配置的助手身份。普通对话沿用原有的助手身份。</p>
        </div>
      </section>
    </div>
    <section className="rounded-lg border border-border bg-card">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <h3 className="text-sm font-semibold">已安装的小程序</h3>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <input ref={input} type="file" accept=".zip,application/zip" hidden aria-label="小程序文件" onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ""
            if (file) void install(file)
          }} />
          <Button variant="outline" disabled={disabled} onClick={() => update({ miniapps: [] })}>恢复默认</Button>
          <Button disabled={disabled || dirty} onClick={() => input.current?.click()}>安装小程序</Button>
        </div>
      </header>
      {ordered.length === 0 ? <p className="px-4 py-6 text-sm text-foreground/80">还没有安装小程序，安装后就能设置开放范围和顺序。</p> : (
        <ul className="space-y-3 px-3 py-3 sm:px-4">
          {ordered.map(({ name, open }, index) => {
            const app = byName.get(name)!
            const Icon = NAV_TAB_ICONS[app.icon ?? ""] ?? LayoutGrid
            return <li key={name} className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 gap-y-2 rounded-lg border border-border bg-background p-3" onDragOver={(event) => {
              if (!disabled) event.preventDefault()
            }} onDrop={(event) => {
              event.preventDefault()
              if (!disabled) move(event.dataTransfer.getData("application/x-blade-miniapp"), name)
            }}>
              <button type="button" draggable={!disabled} disabled={disabled} aria-label={`调整${app.title}顺序`}
                title="拖动或用方向键调整顺序" className="grid size-8 cursor-grab place-items-center rounded-md hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50"
                onDragStart={(event) => event.dataTransfer.setData("application/x-blade-miniapp", name)}
                onKeyDown={(event) => {
                  const target = event.key === "ArrowUp" ? ordered[index - 1] : event.key === "ArrowDown" ? ordered[index + 1] : undefined
                  if (target) { event.preventDefault(); move(name, target.name) }
                }}><GripVertical size={18} aria-hidden="true" /></button>
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Icon size={18} aria-hidden="true" className="shrink-0 text-primary" />
                  <h4 className="truncate text-sm font-medium" title={app.title}>{app.title}</h4>
                  <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs text-foreground/80">{app.builtin ? "内置" : "单位上传"}</span>
                </div>
                <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-3">
                  <label htmlFor={`miniapp-open-${name}`} className="flex items-center gap-2 text-sm">
                    <Switch id={`miniapp-open-${name}`} checked={open} disabled={disabled} aria-label={`开放${app.title}`}
                      className="data-[state=unchecked]:bg-muted-foreground/55!"
                      onCheckedChange={(checked) => update({ miniapps: ordered.map((item) => item.name === name ? { name, open: checked } : item) })} />
                    <span>{open ? "开放" : "不开放"}</span>
                  </label>
                  {!app.builtin && <Button variant="outline" disabled={disabled || dirty} aria-label={`移除${app.title}`} onClick={async () => {
                    if (await confirm({ title: `移除「${app.title}」？`, description: "入口将消失，自动处理将停止。已有对话和业务数据会保留。", confirmText: "移除" })) {
                      await execute((init) => getClient().admin.miniapps.remove(name, init)).catch(() => {})
                    }
                  }}>移除</Button>}
                </div>
              </div>
              <div className="col-start-2 min-w-0"><MiniappDetails app={app} /><MiniappSecrets app={app} disabled={disabled} /></div>
            </li>
          })}
        </ul>
      )}
      <p className="border-t border-border px-4 py-3 text-xs leading-relaxed text-foreground/80">
        保存后，已开放的小程序对全单位成员可用，其左侧入口按列表顺序分组显示。关闭开放会暂停入口和自动触发，已有数据保留。
      </p>
    </section>
  </div>
}

function MiniappSecrets({ app, disabled }: { app: MiniappUploadPreview; disabled: boolean }) {
  const [status, setStatus] = useState<Record<string, "unfilled" | "filled" | "changed">>({})
  const [values, setValues] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: approval state changes when destinations change, even if the secret names are shared
  useEffect(() => {
    if (!app.secrets?.length) return
    const controller = new AbortController()
    void getClient().admin.miniapps.secrets(app.name, { signal: controller.signal }).then((next) => {
      if (!controller.signal.aborted) setStatus(next)
    }).catch((error: unknown) => { if (!controller.signal.aborted) showError(error instanceof Error ? error : new Error("无法读取填写状态")) })
    return () => controller.abort()
  }, [app.name, app.secrets, app.http])
  const save = async (key: string, value: string) => {
    setSaving(true)
    try {
      setStatus(await getClient().admin.miniapps.setSecret(app.name, key, value, app.secret_origins?.[key] ?? []))
      setValues((previous) => ({ ...previous, [key]: "" }))
    } catch (error) { showError(error instanceof Error ? error : new Error("密钥保存失败")) }
    finally { setSaving(false) }
  }
  return <div className="mt-2 space-y-2">{app.secrets?.map((key) => <div key={key} className="flex flex-wrap items-center gap-2">
    <label className="text-xs" htmlFor={`secret-${app.name}-${key}`}>{key}（{status[key] === "changed" ? "需重新填写" : status[key] === "filled" ? "已填写" : "未填写"}）</label>
    <input id={`secret-${app.name}-${key}`} type="password" autoComplete="new-password" className="rounded border border-border bg-background px-2 py-1 text-sm" aria-label={`填写 ${key}`} value={values[key] ?? ""} disabled={disabled || saving} onChange={(event) => setValues({ ...values, [key]: event.target.value })} />
    <Button variant="outline" disabled={disabled || saving || !values[key]} onClick={() => void save(key, values[key])}>保存密钥</Button>
    <Button variant="outline" disabled={disabled || saving || !status[key] || status[key] === "unfilled"} onClick={() => void save(key, "")}>清除密钥</Button>
  </div>)}</div>
}
