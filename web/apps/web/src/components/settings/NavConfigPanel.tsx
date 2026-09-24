import { useEffect, useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowDown, ArrowUp, Info, Link2, Lock, MessageSquarePlus, Plus, Trash2 } from "lucide-react"
import { apiFetch } from "@/agent/api/client"
import { useRuntimeFeaturesStore, type NavTabSetting } from "@/agent"
import {
  MAX_NAV_TABS,
  NAV_TABS,
  NAV_TAB_ICONS,
  isSameOriginLinkUrl,
  isValidLinkTabUrl,
  type NavTabDef,
  type NavTabOpenMode,
} from "@/lib/nav-tabs"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { cn } from "@/lib/utils"

interface NavConfigResponse {
  tabs: NavTabSetting[]
}

/** 面板的一行。def 为 null 时是管理员自定义的链接页签。 */
interface DraftTab {
  def: NavTabDef | null
  id: string
  visible: boolean
  name: string
  icon: string
  openMode: NavTabOpenMode
  url: string
}

function normalizeOpenMode(def: NavTabDef | null, raw: string | undefined): NavTabOpenMode {
  // 链接页签（def 为 null）只有新开标签一种模式，历史存过 panel 的也归一到
  // window——否则 draft 与保存序列化的值不一致，保存后 dirty 永远为真。
  if (!def) return "window"
  if (raw === "panel" || raw === "window") return raw
  return def.defaultOpenMode ?? "panel"
}

function buildDraft(configured: NavTabSetting[]): DraftTab[] {
  const defs = new Map(NAV_TABS.map((def) => [def.id, def]))
  const draft: DraftTab[] = []
  const seen = new Set<string>()
  for (const setting of configured) {
    if (seen.has(setting.id)) continue
    const def = defs.get(setting.id)
    if (!def && !setting.url?.trim()) continue
    seen.add(setting.id)
    draft.push({
      def: def ?? null,
      id: setting.id,
      visible: setting.visible !== false,
      name: setting.name ?? "",
      icon: setting.icon && NAV_TAB_ICONS[setting.icon] ? setting.icon : "",
      openMode: normalizeOpenMode(def ?? null, setting.open_mode),
      url: setting.url ?? "",
    })
  }
  for (const def of NAV_TABS) {
    if (!seen.has(def.id))
      draft.push({
        def,
        id: def.id,
        // 未配置过的页签跟侧栏一样用注册表默认：默认不展示的（如还在验证
        // 阶段的协同）在面板里也应该是关着的，否则一打开面板就显示成
        // “展示”，保存一下反而把它打开了。
        visible: def.defaultVisible !== false,
        name: "",
        icon: "",
        openMode: def.defaultOpenMode ?? "panel",
        url: "",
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
      // 侧栏经 useNavEntries 读 runtime store（平时由 /api/config 启动时填充），
      // 这里同步一份，管理员自己的导航立即生效；其他用户刷新后生效。
      useRuntimeFeaturesStore.getState().setFeatures({ navTabs: data.tabs })
    },
  })

  const dirty = useMemo(() => {
    if (!draft || !query.data) return false
    const saved = buildDraft(query.data.tabs)
    return JSON.stringify(saved.map(rowKey)) !== JSON.stringify(draft.map(rowKey))
  }, [draft, query.data])
  // 链接页签必须有名称和合法 http(s) 地址、且不与本站同源，才允许保存
  // （协议服务端也会校验；同源判定只能在浏览器侧做）。
  const invalidLink = useMemo(
    () =>
      (draft ?? []).some(
        (row) =>
          !row.def &&
          (!row.name.trim() || !isValidLinkTabUrl(row.url) || isSameOriginLinkUrl(row.url)),
      ),
    [draft],
  )
  const atTabLimit = (draft?.length ?? 0) >= MAX_NAV_TABS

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
            key={row.id}
            row={row}
            note={
              row.def?.requires === "hub" && !hubEnabled
                ? "本环境未接入能力中心，此页签不会展示"
                : undefined
            }
            isFirst={index === 0}
            isLast={index === draft.length - 1}
            onPatch={(patch) => patchRow(index, patch)}
            onMove={(delta) => moveRow(index, delta)}
            onDelete={
              row.def
                ? undefined
                : () => setDraft((rows) => (rows ? rows.filter((_, i) => i !== index) : rows))
            }
          />
        ))}
        <button
          type="button"
          disabled={atTabLimit}
          onClick={() =>
            setDraft((rows) =>
              rows
                ? [
                    ...rows,
                    {
                      def: null,
                      id: `link-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                      visible: true,
                      name: "",
                      icon: "link",
                      openMode: "window",
                      url: "",
                    },
                  ]
                : rows,
            )
          }
          className="flex w-full items-center gap-2 px-4 py-3 text-sm text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent)/0.5)] hover:text-[hsl(var(--foreground))] disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent"
        >
          <Plus size={14} aria-hidden="true" />
          {atTabLimit
            ? `页签数已达上限（${MAX_NAV_TABS} 个），删除一些后再添加`
            : "添加链接页签（把一个网址挂进导航，比如已上线的应用）"}
        </button>
      </div>

      <div className="flex items-center gap-3">
        <button
          type="button"
          disabled={!dirty || invalidLink || saveMutation.isPending}
          onClick={() =>
            draft &&
            saveMutation.mutate(
              draft.map((row) => ({
                id: row.id,
                visible: row.visible,
                name: row.name.trim(),
                icon: row.icon,
                open_mode: row.def ? row.openMode : "window",
                url: row.def ? "" : row.url.trim(),
              })),
            )
          }
          className="rounded-md bg-[hsl(var(--primary))] px-4 py-2 text-sm text-[hsl(var(--primary-foreground))] disabled:opacity-50"
        >
          {saveMutation.isPending ? "保存中…" : "保存"}
        </button>
        {invalidLink ? (
          <span className="text-sm text-[hsl(var(--swf-warning))]">
            链接页签需要名称和合法的 http(s) 地址，且不能与本站同源
          </span>
        ) : saveMutation.isError ? (
          <span className="text-sm text-[hsl(var(--destructive))]">保存失败，请重试</span>
        ) : null}
        {!dirty && saveMutation.isSuccess ? (
          <span className="text-sm text-[hsl(var(--muted-foreground))]">已保存，其他用户刷新页面后生效</span>
        ) : null}
      </div>

      <p className="flex items-center gap-2 rounded-md bg-[hsl(var(--muted))] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
        <Info size={13} className="shrink-0" />
        全部隐藏后，导航只保留对话。用户刷新页面后看到新配置。链接页签总是新开标签打开，
        地址支持 {"{HOST}"} 占位符（替换为访问者的地址，内网部署推荐写 http://{"{HOST}"}:端口/）。
      </p>
    </div>
  )
}

function rowKey(row: DraftTab) {
  return [row.id, row.visible, row.name.trim(), row.icon, row.openMode, row.url.trim()]
}

function NavTabRow({
  row,
  note,
  isFirst,
  isLast,
  onPatch,
  onMove,
  onDelete,
}: {
  row: DraftTab
  note?: string
  isFirst: boolean
  isLast: boolean
  onPatch: (patch: Partial<Omit<DraftTab, "def">>) => void
  onMove: (delta: -1 | 1) => void
  onDelete?: () => void
}) {
  const Icon = (row.icon && NAV_TAB_ICONS[row.icon]) || row.def?.defaultIcon || Link2
  const arrowClass =
    "grid h-6 w-6 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] disabled:opacity-30"
  const renamed = Boolean(row.def && row.name.trim() && row.name.trim() !== row.def.defaultName)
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
        placeholder={row.def ? row.def.defaultName : "名称（必填）"}
        maxLength={12}
        className="w-40 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--input))] px-2.5 py-1.5 text-sm"
      />
      {!row.def ? (
        <input
          value={row.url}
          onChange={(event) => onPatch({ url: event.target.value })}
          placeholder="https://… 或 http://{HOST}:端口/"
          maxLength={2048}
          className={cn(
            "min-w-0 flex-1 rounded-md border bg-[hsl(var(--input))] px-2.5 py-1.5 font-mono text-xs",
            row.url.trim() && (!isValidLinkTabUrl(row.url) || isSameOriginLinkUrl(row.url))
              ? "border-[hsl(var(--destructive))]"
              : "border-[hsl(var(--border))]",
          )}
        />
      ) : null}
      {row.def ? <div className="flex-1" /> : null}
      {row.def ? (
      <div className="flex shrink-0 items-center rounded-md bg-[hsl(var(--muted))] p-0.5">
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
      ) : (
        <span className="shrink-0 rounded bg-[hsl(var(--muted))] px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">
          新开标签
        </span>
      )}
      <span className="text-xs text-[hsl(var(--muted-foreground))]">{row.visible ? "展示" : "隐藏"}</span>
      <button
        type="button"
        role="switch"
        aria-checked={row.visible}
        aria-label={`${row.name.trim() || row.def?.defaultName || "链接页签"}显隐`}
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
      {onDelete ? (
        <button
          type="button"
          aria-label="删除链接页签"
          title="删除链接页签"
          onClick={onDelete}
          className="grid h-7 w-7 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--swf-danger-soft))] hover:text-[hsl(var(--swf-danger))]"
        >
          <Trash2 size={13} />
        </button>
      ) : null}
    </div>
    <p className="mt-1.5 pl-[52px] text-[11.5px] text-[hsl(var(--muted-foreground))]">
      {row.def ? (
        <>
          {renamed ? `原名「${row.def.defaultName}」 · ` : ""}
          {row.def.description}
        </>
      ) : (
        "管理员添加的链接页签（新开标签打开）"
      )}
      {note ? <span className="text-[hsl(var(--swf-warning))]"> · {note}</span> : null}
    </p>
    </div>
  )
}
