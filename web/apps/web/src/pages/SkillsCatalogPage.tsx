import { type ReactNode, useState } from "react"
import { keepPreviousData, queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Flame, Plus, Search, Trophy } from "lucide-react"
import { useLocation } from "wouter"
import { toast } from "sonner"
import { Button } from "@blade-hq/ui/components/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { skillsApi, useAuthStore } from "@/agent"
import type { StoreSkill, StoreSkillDetail, StoreSort } from "@/agent/api/resources/skills"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { SkillUseCases } from "@/components/home/SkillUseCases"
import { queryKeys } from "@/lib/query-keys"
import { catalogSkills, customizeSkillDraft, rankCatalogSkills, skillCategory, skillName, skillOrigin, type CatalogSource } from "@/lib/skills-catalog"

const sorts: [StoreSort, string][] = [
  ["mix", "综合"],
  ["installs", "安装量"],
  ["calls", "使用量"],
  ["newest", "最新"],
]
const sources: [CatalogSource, string][] = [["all", "全部来源"], ["market", "市场"], ["mine", "我的技能"]]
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
      <div className="mx-auto max-w-5xl px-4 py-6 sm:px-8 sm:py-9">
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
  const activeSource = restricted && source === "all" ? "market" : source
  const [keyword, setKeyword] = useState("")
  const [category, setCategory] = useState("")
  const [installFilter, setInstallFilter] = useState<InstallFilter>("all")
  const [sort, setSort] = useState<StoreSort>("mix")
  const [selected, setSelected] = useState<StoreSkill | null>(null)
  const store = useQuery({
    ...storeSkillsQuery(userId, sort),
    placeholderData: (previous, query) => query?.queryKey[1] === (userId ?? null) ? keepPreviousData(previous) : undefined,
  })
  const rankingStore = useQuery({ ...storeSkillsQuery(userId, "mix"), enabled: activeSource !== "mine" })
  const skills = store.data?.skills ?? []
  const market = catalogSkills(rankingStore.data?.skills ?? [], "market")
  const base = catalogSkills(skills, activeSource)
  const categories = [...new Set(base.map(skillCategory))]
  const activeCategory = categories.includes(category) ? category : ""
  const term = keyword.trim().toLowerCase()
  const filtered = base.filter((skill) => {
    if (activeCategory && skillCategory(skill) !== activeCategory) return false
    if (!restricted && installFilter !== "all" && skill.is_installed !== (installFilter === "installed")) return false
    return !term || `${skill.id} ${skillName(skill)} ${skill.description ?? ""} ${skill.org_display_name ?? ""}`
      .toLowerCase().includes(term)
  })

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
  const ranks = [
    { title: "近 7 天热门", metric: "recent_call_count", icon: Flame },
    { title: "安装最多", metric: "install_count", icon: Trophy },
  ] as const

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">技能</h1>
        <Button onClick={() => navigate("/studio/skill-editor")}><Plus size={16} />新建技能</Button>
      </header>
      <div className="flex flex-wrap gap-2" aria-label="技能来源">
        {sources.filter(([id]) => !restricted || id !== "all").map(([id, title]) => (
          <Button key={id} size="sm" variant={activeSource === id ? "secondary" : "ghost"}
            aria-pressed={activeSource === id} onClick={() => { setSource(id); setCategory("") }}>
            {title}
          </Button>
        ))}
      </div>
      {activeSource !== "mine" && (
        <div className="grid gap-4 md:grid-cols-2">
          {ranks.map(({ title, metric, icon: Icon }) => (
            <section key={metric} className={panel} aria-label={title}>
              <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold"><Icon size={16} />{title}</h2>
              {rankCatalogSkills(market.filter((skill) => (skill[metric] ?? 0) > 0), metric).map((skill) => (
                <button type="button" key={skill.id} onClick={() => open(skill)}
                  className="flex w-full items-center gap-3 rounded-md px-2 py-2 text-left text-sm hover:bg-accent">
                  <span className="min-w-0 flex-1 truncate">{skillName(skill)}</span>
                  <span className="shrink-0 text-muted-foreground">{count(skill[metric])} {metric === "install_count" ? "人" : "次"}</span>
                </button>
              ))}
              {!market.some((skill) => (skill[metric] ?? 0) > 0) && (
                <p className="py-2 text-xs text-muted-foreground">{rankingStore.isPending ? "正在获取技能…" : "暂无排行"}</p>
              )}
            </section>
          ))}
        </div>
      )}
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
      {categories.length > 0 && (
        <div className="flex flex-wrap gap-2" aria-label="技能分类">
          <Button size="sm" variant={!activeCategory ? "secondary" : "ghost"} aria-pressed={!activeCategory}
            onClick={() => setCategory("")}>全部分类</Button>
          {categories.map((name) => (
            <Button key={name} size="sm" variant={activeCategory === name ? "secondary" : "ghost"}
              aria-pressed={activeCategory === name} onClick={() => setCategory(name)}>{name}</Button>
          ))}
        </div>
      )}
      {store.isPending ? <p className={empty}>正在获取技能…</p> : store.isError || store.data?.ok === false ? (
        <div className={empty}>
          技能市场暂时连不上 <Button variant="outline" onClick={() => void store.refetch()}>重试</Button>
        </div>
      ) : (
        <>
          {(store.data?.total ?? 0) > skills.length && (
            <p className="text-xs text-muted-foreground">当前只加载了前 {skills.length} 个技能。</p>
          )}
          {!filtered.length && <p className={empty}>没有匹配的技能</p>}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-busy={store.isFetching}>
            {filtered.map((skill) => (
              <article key={skill.id} className={`${panel} flex min-w-0 flex-col gap-3`}>
                <button type="button" className="min-w-0 space-y-1 text-left hover:underline" onClick={() => open(skill)}>
                  <span className="block truncate text-[15px] font-semibold">{skillName(skill)}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {skillCategory(skill)} · {skill.is_preset ? "市场" : skill.org_display_name || skill.id.split("/")[0]}
                  </span>
                </button>
                <p className="line-clamp-2 min-h-[2.5em] text-sm text-muted-foreground">{skill.description || "暂无描述"}</p>
                {activeSource === "mine" && skill.forked_from && <p className="text-xs text-muted-foreground">{skillOrigin(skill)}</p>}
                <div className="mt-auto flex flex-wrap items-center justify-end gap-2">
                  {skill.is_installed === true && <span className="mr-auto text-xs text-muted-foreground">已安装</span>}
                  {activeSource === "mine" && <Button size="sm" variant="ghost"
                    onClick={() => navigate(`/studio/skill-editor?skill_id=${encodeURIComponent(skill.id)}`)}>编辑</Button>}
                  <Button size="sm" variant="outline" onClick={() => customize(skill)}>改一份</Button>
                  <Button size="sm" disabled={install.isPending} onClick={() => useSkill(skill)}>
                    {install.isPending && install.variables?.id === skill.id ? "安装中…" : skill.is_installed === false ? "安装并使用" : "去使用"}
                  </Button>
                </div>
              </article>
            ))}
          </div>
        </>
      )}
      <SkillDetailDialog skill={current} onClose={() => setSelected(null)} onUse={useSkill} onCustomize={customize}
        onTry={goChat} previewPending={canPreview && detail.isPending} installing={install.isPending}
        useCases={current && <SkillUseCases key={current.id} skillId={current.id} />} />
    </div>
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
