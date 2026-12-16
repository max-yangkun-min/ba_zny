import { useQuery } from "@tanstack/react-query"
import type { Editor } from "@tiptap/react"
import { BookOpen, Sparkles } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { composerPopoverSide } from "@blade-hq/ui/lib/composer-popover-side"
import { useRef, useState } from "react"
import { useAuthStore } from "@/agent/stores/auth-store"
import { getClient } from "@/agent/api/client"
import type { KnowledgeBase } from "@/agent/schemas/knowledge-base"
import { CategoryRail } from "./CategoryRail"
import { PinButton } from "./PinButton"
import { usePins } from "./pins"
import {
  KNOWLEDGE_GROUPS,
  SKILL_GROUPS,
  matchKnowledgeItems,
  matchSkillItems,
  matchesFocus,
  textTags,
} from "./taxonomy"
import { useCatalogFocus } from "./use-catalog-focus"

interface SkillRow {
  skillId: string
  displayName: string
  description: string
  local: boolean
  installed: boolean
  catIds: string[]
}

interface KnowledgeRow {
  id: number
  name: string
  description: string
  catIds: string[]
}

export function skillRows(payload: unknown): SkillRow[] {
  const body = payload && typeof payload === "object" ? payload as { skills?: unknown; ok?: boolean } : null
  if (body?.ok === false || (!Array.isArray(body?.skills) && !Array.isArray(payload))) throw new Error("技能列表暂时无法加载")
  const rows = Array.isArray(body?.skills) ? body.skills : Array.isArray(payload) ? payload : []
  const seen = new Set<string>()
  const items: SkillRow[] = []
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    const own = record.is_owner === true || record.org_is_mine === true
    const market = record.is_preset === true
    if (!own && !market) continue
    const skillId = String(record.id || record.skill_id || "")
    if (!skillId || seen.has(skillId)) continue
    seen.add(skillId)
    const displayName = String(record.display_name || record.displayName || record.name || skillId)
    const description = String(record.description || "")
    const tags = textTags(record.tags ?? record.labels)
    if (typeof record.category === "string" && record.category.trim()) tags.push(record.category.trim())
    items.push({
      skillId,
      displayName,
      description,
      local: record.local === true,
      installed: record.is_installed !== false && record.installed !== false,
      catIds: matchSkillItems(skillId, displayName, description, tags),
    })
  }
  return items
}

export function knowledgeRows(payload: unknown): KnowledgeRow[] {
  if (payload && typeof payload === "object" && "ok" in payload && payload.ok === false) {
    throw new Error("知识库列表暂时无法加载")
  }
  const list = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && Array.isArray((payload as { items?: unknown }).items)
      ? (payload as { items: unknown[] }).items
      : null
  if (!list) throw new Error("知识库列表暂时无法加载")
  const seen = new Set<number>()
  const items: KnowledgeRow[] = []
  for (const row of list) {
    if (!row || typeof row !== "object") continue
    const record = row as KnowledgeBase & { summary?: string; intro?: string; tags?: unknown; labels?: unknown }
    if (typeof record.id !== "number" || seen.has(record.id)) continue
    const published = record.visibility === "public"
    const own = typeof record.owner_user_id === "string" && record.owner_user_id.length > 0
    if (!published && !own) continue
    seen.add(record.id)
    const description = record.description || record.summary || record.intro || ""
    items.push({
      id: record.id,
      name: record.name || "",
      description,
      catIds: matchKnowledgeItems(record.name || "", description, textTags(record.tags ?? record.labels)),
    })
  }
  return items
}

export function ComposerCatalogButtons({ editor, disabled }: { editor: Editor | null; disabled?: boolean }) {
  return (
    <>
      <CatalogPopover kind="skill" editor={editor} disabled={disabled} />
      <CatalogPopover kind="kb" editor={editor} disabled={disabled} />
    </>
  )
}

function CatalogPopover({ kind, editor, disabled }: { kind: "skill" | "kb"; editor: Editor | null; disabled?: boolean }) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [menuBox, setMenuBox] = useState<ReturnType<typeof composerPopoverSide>>({ side: "bottom", maxHeight: 320 })
  const label = kind === "skill" ? "技能" : "知识库"
  const userId = useAuthStore((state) => state.user?.id)
  const query = useQuery({
    queryKey: ["composer-catalog", kind, userId ?? null],
    retry: false,
    enabled: open,
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      const client = getClient()
      if (kind === "skill") {
        return skillRows(await client.jsonFromInit("/api/skill-store/catalog?limit=1000", { signal }))
      }
      return knowledgeRows(await client.jsonFromInit("/api/registry/kb?scope=all", { signal }))
    },
  })
  const rows = (query.isError ? [] : query.data ?? []) as Array<SkillRow | KnowledgeRow>
  const groups = kind === "skill" ? SKILL_GROUPS : KNOWLEDGE_GROUPS
  const { focus, openId, counts, setFocus, setOpenId } = useCatalogFocus(groups, rows.map((row) => row.catIds))
  const pins = usePins(kind)
  const visible = pins.order(
    rows.filter((row) => matchesFocus(row.catIds, groups, focus)),
    (row) => kind === "skill" ? (row as SkillRow).skillId : String((row as KnowledgeRow).id),
  )

  function insert(row: SkillRow | KnowledgeRow) {
    if (!editor) return
    if (kind === "kb") {
      const item = row as KnowledgeRow
      editor.chain().focus().insertContent([
        { type: "pluginMention", attrs: { provider: "plugin", plugin: "knowledge-library", server: "library", id: String(item.id), label: item.name || "知识库" } },
        { type: "text", text: " " },
      ]).run()
    } else {
      const item = row as SkillRow
      editor.chain().focus().insertContent([
        { type: "skillMention", attrs: { skillId: item.skillId, displayName: item.displayName, description: item.description, local: item.local, installed: item.installed } },
        { type: "text", text: " " },
      ]).run()
    }
    setOpen(false)
  }

  return (
    <Popover open={open} onOpenChange={(next) => {
      if (next) {
        const rect = triggerRef.current?.getBoundingClientRect()
        if (rect) setMenuBox(composerPopoverSide(rect, 8))
      }
      setOpen(next)
    }}>
      <PopoverTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled || !editor}
          className="flex h-9 shrink-0 items-center gap-1 rounded-full px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
        >
          {kind === "skill" ? <Sparkles size={14} aria-hidden="true" /> : <BookOpen size={14} aria-hidden="true" />}
          {label}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side={menuBox.side}
        align="start"
        sideOffset={8}
        avoidCollisions={false}
        style={{ maxHeight: menuBox.maxHeight }}
        className="w-[min(560px,calc(100vw-2rem))] gap-2 overflow-hidden p-2"
      >
        <div className="flex min-h-0 gap-2">
          <div className="min-h-0 overflow-y-auto" style={{ maxHeight: Math.max(0, menuBox.maxHeight - 16) }}>
            <CategoryRail
              label={kind === "skill" ? "技能分类" : "知识库分类"}
              groups={groups}
              counts={counts}
              focus={focus}
              openId={openId}
              onFocus={setFocus}
              onOpen={setOpenId}
            />
          </div>
          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto" style={{ maxHeight: Math.max(0, menuBox.maxHeight - 16) }}>
            {query.isPending ? <p className="px-2 py-3 text-xs text-muted-foreground">正在加载…</p> : null}
            {query.isError ? (
              <div role="alert" className="flex flex-wrap items-center gap-2 px-2 py-3 text-xs text-destructive">
                <span>{label}列表暂时没有加载出来</span>
                <button type="button" className="rounded-md border border-border px-2 py-1 text-foreground"
                  disabled={query.isFetching} onClick={() => void query.refetch()}>
                  {query.isFetching ? "重试中…" : "重试"}
                </button>
              </div>
            ) : null}
            {!query.isPending && !query.isError && !visible.length ? (
              <p className="px-2 py-3 text-xs text-muted-foreground">
                {rows.length ? `这一分类下没有${label}` : `当前没有可使用的${label}`}
              </p>
            ) : null}
            {visible.map((row) => {
              const id = kind === "skill" ? (row as SkillRow).skillId : String((row as KnowledgeRow).id)
              const title = kind === "skill" ? (row as SkillRow).displayName : (row as KnowledgeRow).name
              const description = row.description
              return (
                <div key={id} className="flex items-start gap-1 rounded-md pr-1 hover:bg-accent">
                  <button type="button" title={description} onClick={() => insert(row)} className="min-w-0 flex-1 px-2 py-2 text-left">
                    <span className="block truncate text-sm">{title}</span>
                    {description ? <span className="line-clamp-2 text-[11px] text-muted-foreground">{description}</span> : null}
                  </button>
                  <PinButton pinned={pins.isPinned(id)} onToggle={() => pins.toggle(id)} />
                </div>
              )
            })}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}
