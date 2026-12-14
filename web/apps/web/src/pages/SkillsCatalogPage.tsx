import { type ReactNode, useLayoutEffect, useRef, useState } from "react"
import { keepPreviousData, queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Plus, Search } from "lucide-react"
import { useLocation } from "wouter"
import { toast } from "sonner"
import { Button } from "@blade-hq/ui/components/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { skillsApi, useAuthStore } from "@/agent"
import type { StoreSkill, StoreSkillDetail, StoreSort } from "@/agent/api/resources/skills"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { SkillUseCases } from "@/components/home/SkillUseCases"
import { queryKeys } from "@/lib/query-keys"
import { catalogSkills, customizeSkillDraft, skillCategory, skillName, skillOrigin, type CatalogSource } from "@/lib/skills-catalog"
import { CategoryRail } from "@/catalog/CategoryRail"
import { catalogCardGridClass } from "@/catalog/catalog-layout"
import { PinButton } from "@/catalog/PinButton"
import { usePins } from "@/catalog/pins"
import { SKILL_GROUPS, matchSkillItems, matchesFocus, textTags } from "@/catalog/taxonomy"
import { useCatalogFocus } from "@/catalog/use-catalog-focus"
import { skillFocusSig, skillListSig, skillPageCount, skillPagerItems, SKILL_PAGE_SIZE } from "./skill-pager"

const sorts: [StoreSort, string][] = [
  ["mix", "综合"],
  ["installs", "安装量"],
  ["calls", "使用量"],
  ["newest", "最新"],
]
const sourceTabs: [Exclude<CatalogSource, "all">, string][] = [["market", "市场"], ["mine", "我的技能"]]
const installFilters = [["all", "全部"], ["installed", "已安装"], ["uninstalled", "未安装"]] as const
type InstallFilter = typeof installFilters[number][0]

const panel = "rounded-xl border border-border bg-card p-4"
const empty = "rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground"
const count = (value?: number) => (value ?? 0).toLocaleString()

function storeSkillsQuery(userId: string | undefined, sort: StoreSort) {
  return queryOptions({
    queryKey: queryKeys.skills.bladehubCatalogSorted(userId, sort),
    queryFn: ({ signal }) => skillsApi.listStoreSkills({ signal }, sort),
    staleTime: 30_000,
  })
}

export function SkillsCatalogPage() {
  return (
    <main className="h-full min-w-0 overflow-y-auto bg-background">
      <div className="w-full px-4 py-6 sm:px-8 sm:py-9">
        <SkillsCatalogContent />
      </div>
    </main>
  )
}

export function SkillsCatalogContent() {
  const [, navigate] = useLocation()
  const client = useQueryClient()
  const userId = useAuthStore((state) => state.user?.id)
  const restricted = usePackProfileStore((state) => state.profile?.skills_market_and_mine === true)
  const [source, setSource] = useState<CatalogSource>("all")
  const [keyword, setKeyword] = useState("")
  const [installFilter, setInstallFilter] = useState<InstallFilter>("all")
  const [sort, setSort] = useState<StoreSort>("mix")
  const [selected, setSelected] = useState<StoreSkill | null>(null)
  const store = useQuery({
    ...storeSkillsQuery(userId, sort),
    placeholderData: (previous, query) => query?.queryKey[1] === (userId ?? null) ? keepPreviousData(previous) : undefined,
  })
  const skills = store.data?.skills ?? []
  const base = catalogSkills(skills, source)
  const term = keyword.trim().toLowerCase()
  const filtered = base.filter((skill) => {
    if (!restricted && installFilter !== "all" && skill.is_installed !== (installFilter === "installed")) return false
    return !term || `${skill.id} ${skillName(skill)} ${skill.description ?? ""} ${skill.org_display_name ?? ""}`
      .toLowerCase().includes(term)
  })
  const skillIds = (skill: StoreSkill) => matchSkillItems(
    skill.id,
    skillName(skill),
    skill.description ?? "",
    [...textTags((skill as { tags?: unknown }).tags), skillCategory(skill)].filter(Boolean),
  )
  const catalog = useCatalogFocus(SKILL_GROUPS, filtered.map(skillIds))
  const pins = usePins("skill")
  const visible = pins.order(
    filtered.filter((skill) => matchesFocus(skillIds(skill), SKILL_GROUPS, catalog.focus)),
    (skill) => skill.id,
  )
  const listSig = skillListSig(
    keyword,
    restricted ? "" : installFilter,
    skillFocusSig(catalog.focus),
    visible.map((skill) => skill.id),
  )
  const [pageState, setPageState] = useState({ sig: "", page: 1 })
  const requested = pageState.sig === listSig ? pageState.page : 1
  const pages = skillPageCount(visible.length)
  const page = Math.min(Math.max(requested, 1), pages)
  const pageSkills = visible.slice((page - 1) * SKILL_PAGE_SIZE, page * SKILL_PAGE_SIZE)
  const scrollHost = useRef<HTMLElement | null>(null)
  const scrollTop = useRef<number | null>(null)
  useLayoutEffect(() => {
    const host = scrollHost.current
    const top = scrollTop.current
    if (!host || top == null) return
    host.scrollTop = top
    scrollTop.current = null
  })
  const goPage = (next: number, button: HTMLButtonElement) => {
    if (!Number.isInteger(next) || next < 1 || next > pages || next === page) return
    const main = button.closest("main")
    scrollHost.current = main instanceof HTMLElement ? main : null
    scrollTop.current = main instanceof HTMLElement ? main.scrollTop : null
    button.blur()
    setPageState({ sig: listSig, page: next })
  }

  // Older Hub versions ignore meta_only and record a use. Keep their list
  // metadata for the dialog when the growth API fields are absent.
  const canPreview = typeof selected?.recent_call_count === "number"
  const detail = useQuery({
    queryKey: ["store-skill-detail", userId, selected?.id],
    queryFn: ({ signal }) => skillsApi.previewStoreSkill(selected!.id, { signal }),
    enabled: canPreview,
    staleTime: 30_000,
  })
  const current = selected && { ...selected, ...detail.data }
  const goChat = (skill: StoreSkill, draft?: string) => {
    const params = new URLSearchParams({ skill: skill.id, skill_name: skillName(skill), installed: skill.is_installed === false ? "0" : "1" })
    if (draft) params.set("draft", draft)
    navigate(`/chat?${params}`)
  }
  const customize = (skill: StoreSkill) => {
    const params = new URLSearchParams({ draft: customizeSkillDraft(skill), select_blank: "1" })
    navigate(`/chat?${params}`)
  }
  const install = useMutation({
    mutationFn: (skill: StoreSkill) => skillsApi.installStoreSkill(skill.id),
    onSuccess: (_, skill) => {
      void client.invalidateQueries({ queryKey: queryKeys.skills.bladehubCatalog(userId) })
      void client.invalidateQueries({ queryKey: ["bladehub-installed-skills"] })
      void client.invalidateQueries({ queryKey: ["store-skill-detail", userId, skill.id] })
      goChat({ ...skill, is_installed: true })
    },
    onError: (_, skill) => toast.error(`「${skillName(skill)}」安装失败，请稍后重试`),
  })
  const useSkill = (skill: StoreSkill) =>
    skill.is_installed === false ? install.mutate(skill) : goChat(skill)
  const open = (skill: StoreSkill) => setSelected(skill)

  return (
    <div className="flex w-full items-start gap-6">
      <CategoryRail
        label="技能分类"
        groups={SKILL_GROUPS}
        counts={catalog.counts}
        focus={catalog.focus}
        openId={catalog.openId}
        onFocus={catalog.setFocus}
        onOpen={catalog.setOpenId}
      />
      <div className="min-w-0 flex-1 space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">技能</h1>
        <Button onClick={() => navigate("/studio/skill-editor")}><Plus size={16} />新建技能</Button>
      </header>
      <div className="flex flex-wrap gap-2" aria-label="技能来源">
        {sourceTabs.map(([id, title]) => (
          <Button key={id} size="sm" variant={source === id ? "secondary" : "ghost"}
            aria-pressed={source === id} onClick={() => setSource(source === id ? "all" : id)}>
            {title}
          </Button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex min-w-36 flex-1 items-center gap-2 rounded-md border border-border bg-card px-3">
          <Search size={16} className="text-muted-foreground" aria-hidden="true" />
          <input aria-label="搜索技能" placeholder="搜索技能" value={keyword} onChange={(event) => setKeyword(event.target.value)}
            className="h-9 w-full bg-transparent text-sm outline-none" />
        </label>
        <select aria-label="技能排序" value={sort} onChange={(event) => setSort(event.target.value as StoreSort)}
          className="h-9 rounded-md border border-border bg-card px-3 text-sm">
          {sorts.map(([id, title]) => <option key={id} value={id}>{title}</option>)}
        </select>
        {!restricted && (
          <select aria-label="安装状态" value={installFilter} onChange={(event) => setInstallFilter(event.target.value as InstallFilter)}
            className="h-9 rounded-md border border-border bg-card px-3 text-sm">
            {installFilters.map(([id, title]) => <option key={id} value={id}>{title}</option>)}
          </select>
        )}
      </div>
      {store.isPending ? <p className={empty}>正在获取技能…</p> : store.isError || store.data?.ok === false ? (
        <div className={empty}>
          技能市场暂时连不上 <Button variant="outline" onClick={() => void store.refetch()}>重试</Button>
        </div>
      ) : (
        <>
          {(store.data?.total ?? 0) > skills.length && (
            <p className="text-xs text-muted-foreground">当前只加载了前 {skills.length} 个技能。</p>
          )}
          {!visible.length && <p className={empty}>{filtered.length ? "这一分类下没有技能" : "没有匹配的技能"}</p>}
          <div>
          <div className={catalogCardGridClass} aria-busy={store.isFetching}>
            {pageSkills.map((skill) => (
              <article key={skill.id} className={`${panel} flex min-w-0 flex-col gap-3`}>
                <div className="flex items-start gap-2">
                <button type="button" className="min-w-0 flex-1 space-y-1 text-left hover:underline" onClick={() => open(skill)}>
                  <span className="block truncate text-[15px] font-semibold">{skillName(skill)}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {skillCategory(skill)} · {skill.is_preset ? "市场" : skill.org_display_name || skill.id.split("/")[0]}
                  </span>
                </button>
                <PinButton pinned={pins.isPinned(skill.id)} onToggle={() => pins.toggle(skill.id)} />
                </div>
                <p className="line-clamp-2 min-h-[2.5em] text-sm text-muted-foreground">{skill.description || "暂无描述"}</p>
                <div className="mt-auto flex flex-wrap items-center justify-end gap-2">
                  <Button size="sm" variant="outline" onClick={() => customize(skill)}>改一份</Button>
                  <Button size="sm" disabled={install.isPending} onClick={() => useSkill(skill)}>
                    {install.isPending && install.variables?.id === skill.id ? "安装中…" : skill.is_installed === false ? "安装并使用" : "去使用"}
                  </Button>
                </div>
              </article>
            ))}
          </div>
          <SkillPager page={page} pages={pages} onPage={goPage} />
          </div>
        </>
      )}
      <SkillDetailDialog skill={current} onClose={() => setSelected(null)} onUse={useSkill} onCustomize={customize}
        onTry={goChat} previewPending={canPreview && detail.isPending} installing={install.isPending}
        useCases={current && <SkillUseCases key={current.id} skillId={current.id} />} />
      </div>
    </div>
  )
}

function SkillPager({ page, pages, onPage }: {
  page: number
  pages: number
  onPage: (next: number, button: HTMLButtonElement) => void
}) {
  if (pages <= 1) return null
  const items = skillPagerItems(page, pages)
  const control = "h-6 min-w-6 cursor-pointer rounded px-2 text-xs leading-5 disabled:cursor-default disabled:bg-transparent"
  return (
    <nav aria-label="技能分页" className="mt-2 flex w-full flex-wrap items-center justify-center gap-1 rounded bg-[hsl(216_33%_97%)] px-1 py-2">
      <PagerButton className={`${control} text-[#646566] disabled:text-[#c8c9cc]`} disabled={page <= 1} onClick={(button) => onPage(page - 1, button)}>
        上一页
      </PagerButton>
      {items.map((item, index) => item === "…" ? (
        <PagerEllipsis key={`gap-${index}`} />
      ) : (
        <PagerButton
          key={item}
          className={item === page
            ? `${control} bg-[#e8f3ff] font-semibold text-[#237cff]`
            : `${control} font-normal text-[#646566]`}
          current={item === page}
          onClick={(button) => onPage(item, button)}
        >
          {item}
        </PagerButton>
      ))}
      <PagerButton className={`${control} text-[#646566] disabled:text-[#c8c9cc]`} disabled={page >= pages} onClick={(button) => onPage(page + 1, button)}>
        下一页
      </PagerButton>
    </nav>
  )
}

function PagerEllipsis() {
  return (
    <span aria-hidden="true" className="inline-flex h-6 min-w-6 select-none items-center justify-center text-xs leading-5 text-[#646566]">
      …
    </span>
  )
}

function PagerButton({ className, disabled, current, onClick, children }: {
  className: string
  disabled?: boolean
  current?: boolean
  onClick: (button: HTMLButtonElement) => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      className={className}
      disabled={disabled}
      aria-disabled={disabled ? "true" : undefined}
      aria-current={current ? "page" : undefined}
      onClick={(event) => onClick(event.currentTarget)}
    >
      {children}
    </button>
  )
}

function SkillDetailDialog({ skill, onClose, onUse, onCustomize, onTry, previewPending, installing, useCases }: {
  skill: StoreSkillDetail | null
  onClose: () => void
  onUse: (skill: StoreSkill) => void
  onCustomize: (skill: StoreSkill) => void
  onTry: (skill: StoreSkill, draft: string) => void
  previewPending: boolean
  installing: boolean
  useCases?: ReactNode
}) {
  return (
    <Dialog open={skill !== null} onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        {skill && (
          <>
            <DialogTitle className="pr-6">{skillName(skill)}</DialogTitle>
            <DialogDescription>{skill.description || "暂无描述"}</DialogDescription>
            <dl className="grid grid-cols-3 gap-3 rounded-lg bg-muted p-3 text-sm">
              <div><dt className="text-xs text-muted-foreground">使用量</dt><dd>{count(skill.call_count)}</dd></div>
              <div><dt className="text-xs text-muted-foreground">安装量</dt><dd>{count(skill.install_count)}</dd></div>
              <div><dt className="text-xs text-muted-foreground">分类</dt><dd>{skillCategory(skill)}</dd></div>
            </dl>
            {skill.forked_from && <p className="text-xs text-muted-foreground">{skillOrigin(skill)}</p>}
            {previewPending && <p className="text-xs text-muted-foreground">正在获取展示资料…</p>}
            {!!skill.showcase?.tries.length && (
              <section className="grid gap-2">
                <h3 className="text-sm font-semibold">试试这样用</h3>
                {skill.showcase.tries.map((prompt) => (
                  <Button key={prompt} variant="outline" className="h-auto justify-start whitespace-normal py-2 text-left"
                    onClick={() => onTry(skill, prompt)}>{prompt}</Button>
                ))}
              </section>
            )}
            {useCases}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" onClick={() => onCustomize(skill)}>改一份</Button>
              <Button disabled={installing} onClick={() => onUse(skill)}>
                {installing ? "安装中…" : skill.is_installed === false ? "安装并使用" : "去使用"}
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
