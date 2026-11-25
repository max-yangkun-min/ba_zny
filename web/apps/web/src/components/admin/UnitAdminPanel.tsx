import { useMutation, useQueryClient } from "@tanstack/react-query"
import { BladeApiError, type DeliveryChanges, type SkinHiddenGroup, type SkinUploadPreview, type UnitDelivery, type UnitImportPreview, type UnitOverview, type UnitPatch } from "@blade-hq/agent-client"
import { Button } from "@blade-hq/ui/components/button"
import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@blade-hq/ui/components/dropdown-menu"
import { Switch } from "@blade-hq/ui/components/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@blade-hq/ui/components/tabs"
import { ChevronDown, CirclePause, Palette, Puzzle } from "lucide-react"
import { useRef, useState, type ComponentType } from "react"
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
  { id: "entries", label: "入口", fields: ["layout", "components", "locks"], Panel: NavConfigPanel },
  { id: "styles", label: "皮肤", fields: ["default_style", "locks", "styles"], Panel: StyleSettings },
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
        if (key === "components" || key === "layout") return JSON.stringify(next[key] ?? []) !== JSON.stringify(data.settings[key] ?? [])
        if (key === "default_style") return (next.default_style || "clean") !== (data.settings.default_style || "clean")
        if (key === "locks") return Boolean(next.locks?.style) !== Boolean(data.settings.locks?.style)
          || JSON.stringify(next.locks?.hidden ?? []) !== JSON.stringify(data.settings.locks?.hidden ?? [])
        if (key === "styles") return JSON.stringify(next.styles?.unavailable ?? []) !== JSON.stringify(data.settings.styles?.unavailable ?? [])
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
    {[...rows, ...preview.warnings].map((row, i) => <span key={i} className="block break-words">{row}</span>)}
  </span>
}

const appearanceLabels: Record<SkinUploadPreview["appearance"]["theme"], string> = {
  default: "跟随系统外观", military: "军旅风", win98: "Windows 98 风",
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
    <span className="block">外观：{appearanceLabels[preview.appearance.theme]}{preview.appearance.detail === "lite" && " · 精简布局"}</span>
    <span className="block">{skinHiddenText(preview.hidden_groups)}</span>
    {preview.ignored.length > 0 && <span className="block">忽略项：{preview.ignored.join("、")}</span>}
  </span>
}

function StyleSettings({ data, settings, busy, update, execute, dirty }: TabProps) {
  const current = settings.default_style || "clean"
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
