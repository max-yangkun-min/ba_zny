import { useEffect, useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowDown, ArrowUp, Info, Lock, MessageSquarePlus } from "lucide-react"
import { apiFetch } from "@/agent/api/client"
import { useRuntimeFeaturesStore, type NavTabSetting } from "@/agent"
import { NAV_TABS, NAV_TAB_ICONS, type NavTabDef, type NavTabOpenMode } from "@/lib/nav-tabs"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"

interface NavConfigResponse {
  tabs: NavTabSetting[]
}

/** 面板的一行：注册表定义 + 当前编辑值。 */
interface DraftTab {
  def: NavTabDef
  visible: boolean
  name: string
  icon: string
  openMode: NavTabOpenMode
}

function normalizeOpenMode(def: NavTabDef, raw: string | undefined): NavTabOpenMode {
  if (raw === "panel" || raw === "window") return raw
  return def.defaultOpenMode ?? "panel"
}

function buildDraft(configured: NavTabSetting[]): DraftTab[] {
  const defs = new Map(NAV_TABS.map((def) => [def.id, def]))
  const draft: DraftTab[] = []
  const seen = new Set<string>()
  for (const setting of configured) {
    const def = defs.get(setting.id)
    if (!def || seen.has(def.id)) continue
    seen.add(def.id)
    draft.push({
      def,
      visible: setting.visible !== false,
      name: setting.name ?? "",
      icon: setting.icon && NAV_TAB_ICONS[setting.icon] ? setting.icon : "",
      openMode: normalizeOpenMode(def, setting.open_mode),
    })
  }
  for (const def of NAV_TABS) {
    if (!seen.has(def.id))
      draft.push({
        def,
        visible: true,
        name: "",
        icon: "",
        openMode: def.defaultOpenMode ?? "panel",
      })
  }
  return draft
}

export function NavConfigPanel() {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: ["admin-nav"],
    queryFn: () => apiFetch<NavConfigResponse>("/api/admin/nav"),
  })
  const hubEnabled = useRuntimeFeaturesStore((state) => state.hubEnabled)
  const [draft, setDraft] = useState<DraftTab[] | null>(null)
  useEffect(() => {
    // 只在首次加载（或错误重试后）初始化 draft。保存成功后的 setQueryData 不能
    // 重建 draft：保存期间控件仍可编辑，重建会把请求返回前的新编辑悄悄丢掉。
    // dirty 判断拿 draft 和 query.data 比，两种情况都能算对。
    setDraft((current) => (current === null && query.data ? buildDraft(query.data.tabs) : current))
  }, [query.data])

  const saveMutation = useMutation({
    mutationFn: (tabs: NavTabSetting[]) =>
      apiFetch<NavConfigResponse>("/api/admin/nav", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tabs }),
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(["admin-nav"], data)
      // 侧栏经 useNavTabs 读 runtime store（平时由 /api/config 启动时填充），
      // 这里同步一份，管理员自己的导航立即生效；其他用户刷新后生效。
      useRuntimeFeaturesStore.getState().setFeatures({ navTabs: data.tabs })
    },
  })

  const dirty = useMemo(() => {
    if (!draft || !query.data) return false
    const saved = buildDraft(query.data.tabs)
    return JSON.stringify(saved.map(rowKey)) !== JSON.stringify(draft.map(rowKey))
  }, [draft, query.data])

  if (query.isError) {
    return (
      <div className="space-y-2 text-sm text-[hsl(var(--muted-foreground))]">
        <p>导航配置暂时无法读取</p>
        <button
          type="button"
          onClick={() => void query.refetch()}
          className="rounded-md border border-[hsl(var(--border))] px-3 py-1 text-[hsl(var(--foreground))]"
        >
          重试
        </button>
      </div>
    )
  }
  if (query.isPending || !draft) {
    return <p className="text-sm text-[hsl(var(--muted-foreground))]">加载中…</p>
  }

  const patchRow = (index: number, patch: Partial<Omit<DraftTab, "def">>) => {
    setDraft((rows) =>
      rows ? rows.map((row, i) => (i === index ? { ...row, ...patch } : row)) : rows,
    )
  }
  const moveRow = (index: number, delta: -1 | 1) => {
    setDraft((rows) => {
      if (!rows) return rows
      const target = index + delta
      if (target < 0 || target >= rows.length) return rows
      const next = [...rows]
      ;[next[index], next[target]] = [next[target], next[index]]
      return next
    })
  }

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">导航配置</h2>
        <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
          配置左侧导航向用户展示哪些页面。对话是产品入口，始终展示；隐藏的页面只是不出现在导航里，功能本身不受影响。
        </p>
      </div>

      <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))]">
        <div className="flex items-center gap-3 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-3">
          <span className="grid h-8 w-8 place-items-center rounded-md bg-[hsl(var(--muted))]">
            <MessageSquarePlus size={15} />
          </span>
          <span className="text-sm font-medium">对话</span>
          <span className="flex items-center gap-1 rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
            <Lock size={10} />
            必选
          </span>
        </div>
        {draft.map((row, index) => (
          <NavTabRow
            key={row.def.id}
            row={row}
            note={
              row.def.requires === "hub" && !hubEnabled
                ? "本环境未接入能力中心，此页签不会展示"
                : undefined
            }
            isFirst={index === 0}
            isLast={index === draft.length - 1}
            onPatch={(patch) => patchRow(index, patch)}
            onMove={(delta) => moveRow(index, delta)}
          />
        ))}
      </div>

      <div className="flex items-center gap-3">
        <button
          type="button"
          disabled={!dirty || saveMutation.isPending}
          onClick={() =>
            draft &&
            saveMutation.mutate(
              draft.map((row) => ({
                id: row.def.id,
                visible: row.visible,
                name: row.name.trim(),
                icon: row.icon,
                open_mode: row.openMode,
              })),
            )
          }
          className="rounded-md bg-[hsl(var(--primary))] px-4 py-2 text-sm text-[hsl(var(--primary-foreground))] disabled:opacity-50"
        >
          {saveMutation.isPending ? "保存中…" : "保存"}
        </button>
        {saveMutation.isError ? (
          <span className="text-sm text-[hsl(var(--destructive))]">保存失败，请重试</span>
        ) : null}
        {!dirty && saveMutation.isSuccess ? (
          <span className="text-sm text-[hsl(var(--muted-foreground))]">已保存，其他用户刷新页面后生效</span>
        ) : null}
      </div>

      <p className="flex items-center gap-2 rounded-md bg-[hsl(var(--muted))] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
        <Info size={13} className="shrink-0" />
        全部隐藏后，导航只保留对话。用户刷新页面后看到新配置。
      </p>
    </div>
  )
}

function rowKey(row: DraftTab) {
  return [row.def.id, row.visible, row.name.trim(), row.icon, row.openMode]
}

function NavTabRow({
  row,
  note,
  isFirst,
  isLast,
  onPatch,
  onMove,
}: {
  row: DraftTab
  note?: string
  isFirst: boolean
  isLast: boolean
  onPatch: (patch: Partial<Omit<DraftTab, "def">>) => void
  onMove: (delta: -1 | 1) => void
}) {
  const Icon = (row.icon && NAV_TAB_ICONS[row.icon]) || row.def.defaultIcon
  const arrowClass =
    "grid h-6 w-6 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] disabled:opacity-30"
  const renamed = row.name.trim() && row.name.trim() !== row.def.defaultName
  return (
    <div className="border-b border-[hsl(var(--border))] px-4 py-3 last:border-b-0">
    <div className="flex items-center gap-3">
      <div className="flex flex-col">
        <button type="button" aria-label="上移" disabled={isFirst} onClick={() => onMove(-1)} className={arrowClass}>
          <ArrowUp size={12} />
        </button>
        <button type="button" aria-label="下移" disabled={isLast} onClick={() => onMove(1)} className={arrowClass}>
          <ArrowDown size={12} />
        </button>
      </div>
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            title="更换图标"
            className="grid h-8 w-8 place-items-center rounded-md bg-[hsl(var(--muted))] hover:bg-[hsl(var(--accent))]"
          >
            <Icon size={15} />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-auto p-2">
          <div className="grid grid-cols-5 gap-1">
            {Object.entries(NAV_TAB_ICONS).map(([iconId, IconOption]) => (
              <button
                key={iconId}
                type="button"
                aria-label={iconId}
                onClick={() => onPatch({ icon: iconId })}
                className={cn(
                  "grid h-8 w-8 place-items-center rounded-md hover:bg-[hsl(var(--accent))]",
                  iconId === row.icon && "bg-[hsl(var(--accent))]",
                )}
              >
                <IconOption size={15} />
              </button>
            ))}
          </div>
        </PopoverContent>
      </Popover>
      <input
        value={row.name}
        onChange={(event) => onPatch({ name: event.target.value })}
        placeholder={row.def.defaultName}
        maxLength={12}
        className="w-40 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--input))] px-2.5 py-1.5 text-sm"
      />
      <div className="flex-1" />
      <div className="flex items-center rounded-md bg-[hsl(var(--muted))] p-0.5">
        {(
          [
            { id: "panel", label: "右侧打开" },
            { id: "window", label: "新开标签" },
          ] as const
        ).map((mode) => (
          <button
            key={mode.id}
            type="button"
            onClick={() => onPatch({ openMode: mode.id })}
            className={cn(
              "rounded px-2 py-1 text-[11px] transition-colors",
              row.openMode === mode.id
                ? "bg-[hsl(var(--card))] font-medium text-[hsl(var(--foreground))] shadow-[var(--swf-shadow-raised)]"
                : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]",
            )}
          >
            {mode.label}
          </button>
        ))}
      </div>
      <span className="text-xs text-[hsl(var(--muted-foreground))]">{row.visible ? "展示" : "隐藏"}</span>
      <button
        type="button"
        role="switch"
        aria-checked={row.visible}
        aria-label={`${row.name.trim() || row.def.defaultName}显隐`}
        onClick={() => onPatch({ visible: !row.visible })}
        className={cn(
          "relative h-5 w-9 rounded-full transition-colors",
          row.visible ? "bg-[hsl(var(--primary))]" : "bg-[hsl(var(--swf-border-strong))]",
        )}
      >
        <span
          className={cn(
            "absolute top-0.5 h-4 w-4 rounded-full bg-white transition-[left]",
            row.visible ? "left-[18px]" : "left-0.5",
          )}
        />
      </button>
    </div>
    <p className="mt-1.5 pl-[52px] text-[11.5px] text-[hsl(var(--muted-foreground))]">
      {renamed ? `原名「${row.def.defaultName}」 · ` : ""}
      {row.def.description}
      {note ? <span className="text-[hsl(var(--swf-warning))]"> · {note}</span> : null}
    </p>
    </div>
  )
}
