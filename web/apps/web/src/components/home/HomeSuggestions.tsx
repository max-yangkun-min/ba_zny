import { lazy, Suspense, useState, type CSSProperties, type ReactNode } from "react"
import "./home-quick-skills.css"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Button } from "@blade-hq/ui/components/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@blade-hq/ui/components/dialog"
import { useAuthStore } from "@/agent/stores/auth-store"
import { HomeSuggestionPicker, type HomeSkill } from "./HomeSuggestionPicker"
import { installStoreSkill, listInstalledRegistrySkills, listStoreSkills } from "@/agent/api/skills"
import { apiFetch } from "@/agent/api/client"
import type { HomeCase } from "@/agent/api/home-cases"
import { queryKeys } from "@/lib/query-keys"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"

const HomeCaseCards = lazy(() => import("./HomeCaseCards"))

type PersonalQuickSkills = { personal: string[] | null }

/* 与 blade-ui-theme.js 的 sceneTone 一致。对不上名字的按 user-1 到 user-5 循环。 */
const NAMED_SCENE_COLORS: Record<string, string> = {
  "合同审查": "#237cff",
  "数据分析": "#14c9c9",
  "报告撰写": "#8d4eda",
  "报告生成": "#8d4eda",
  "信息检索": "#ff7d00",
  "资料检索": "#ff7d00",
  "软件工厂": "#ff5454",
  "自定义常用语": "#237cff",
}
const NAMED_SCENE_ORDER = ["合同审查", "数据分析", "报告撰写", "报告生成", "信息检索", "资料检索", "软件工厂", "自定义常用语"]
const USER_SCENE_COLORS = ["#237cff", "#14c9c9", "#8d4eda", "#ff7d00", "#ff5454"]

function namedSceneColor(text: string): string | null {
  const compact = text.replace(/\s+/g, "")
  if (!compact || compact.length > 16 || compact.includes("更多")) return null
  if (NAMED_SCENE_COLORS[compact]) return NAMED_SCENE_COLORS[compact]
  for (const name of NAMED_SCENE_ORDER) {
    if (compact.includes(name)) return NAMED_SCENE_COLORS[name]
  }
  return null
}

function sceneBarColor(text: string, userIndex: number): { color: string; named: boolean } {
  const named = namedSceneColor(text)
  if (named) return { color: named, named: true }
  return { color: USER_SCENE_COLORS[userIndex % USER_SCENE_COLORS.length], named: false }
}

function QuickSkills({ userId, featured, onSelect }: { userId: string; featured: string[]; onSelect: (skill: HomeSkill) => void }) {
  const client = useQueryClient()
  const key = ["home-quick-skills", userId]
  const preference = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => apiFetch<PersonalQuickSkills>("/api/home/quick-skills", { signal }),
  })
  const installed = useQuery({
    queryKey: [...queryKeys.skills.bladehubInstalled, userId],
    queryFn: ({ signal }) => listInstalledRegistrySkills({ signal }),
    retry: false,
  })
  const market = useQuery({
    queryKey: queryKeys.skills.bladehubCatalogSorted(userId, "mix"),
    queryFn: ({ signal }) => listStoreSkills({ signal }, "mix"),
    retry: false,
    staleTime: 30_000,
  })
  const catalogUnavailable = installed.isError || market.isError || market.data?.ok === false
  const refreshing = installed.isFetching || market.isFetching
  const retryHint = (
    <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
      <span>技能列表暂时没有加载完整</span>
      <button type="button" className="rounded-md border border-border px-2 py-1 text-xs text-foreground"
        disabled={refreshing} onClick={() => {
          if (installed.isError) void installed.refetch()
          if (market.isError || market.data?.ok === false) void market.refetch()
        }}>{refreshing ? "重试中…" : "重试"}</button>
    </div>
  )
  const personal = preference.data?.personal
  const selected = personal?.length ? personal : featured
  const available = new Map<string, HomeSkill>()
  for (const skill of market.isError ? [] : market.data?.skills ?? []) {
    available.set(skill.id, {
      id: skill.id, name: skill.display_name?.trim() || skill.name,
      description: skill.description ?? "", installed: skill.is_installed === true,
    })
  }
  for (const skill of installed.isError ? [] : installed.data ?? []) {
    available.set(skill.id, {
      id: skill.id, name: skill.display_name?.trim() || skill.name,
      description: skill.description ?? "", installed: true,
    })
  }
  const items = [...available.values()].filter((skill) => skill.installed || selected.includes(skill.id))
  const install = useMutation({
    mutationFn: async (skill: HomeSkill) => {
      if (useAuthStore.getState().user?.id !== userId) throw new Error("账号已切换，请重新选择")
      const result = await installStoreSkill(skill.id)
      if (!result.ok) throw new Error("安装失败")
      return skill
    },
    onSuccess: (skill) => {
      void client.invalidateQueries({ queryKey: queryKeys.skills.bladehubInstalled })
      void client.invalidateQueries({ queryKey: queryKeys.skills.bladehubCatalog(userId) })
      if (useAuthStore.getState().user?.id === userId) onSelect({ ...skill, installed: true })
    },
  })
  const [draft, setDraft] = useState<string[] | null>(null)
  const save = useMutation({
    mutationFn: (skill_ids: string[] | null) => {
      if (useAuthStore.getState().user?.id !== userId) throw new Error("账号已切换，请重新选择")
      return apiFetch<PersonalQuickSkills>("/api/home/quick-skills", {
        method: "PUT", body: JSON.stringify({ skill_ids }),
      })
    },
    onMutate: () => client.cancelQueries({ queryKey: key }),
    onSuccess: (result) => {
      client.setQueryData(key, result)
      setDraft(null)
    },
  })

  let userIndex = 0
  const chips = selected.flatMap((id) => {
    const skill = available.get(id)
    if (!skill) return []
    const bar = sceneBarColor(skill.name, userIndex)
    if (!bar.named) userIndex += 1
    return [{ skill, color: bar.color }]
  })
  const editBar = sceneBarColor("编辑常用技能", userIndex)
  return <section aria-label="首页常用技能" className="flex w-full flex-wrap items-center justify-center gap-2">
    {chips.map(({ skill, color }) => <Button key={skill.id} variant="outline" size="sm" type="button" style={{ "--home-skill-bar": color } as CSSProperties} disabled={install.isPending || (!skill.installed && installed.isPending)}
        onClick={() => {
          if (skill.installed) onSelect(skill)
          else install.mutate(skill)
        }}>{skill.name}{!skill.installed && " · 安装并使用"}</Button>)}
    {install.isError && <p role="alert" className="text-sm text-destructive">技能安装失败，请稍后重试</p>}
    {catalogUnavailable && draft === null && retryHint}
    <Button variant="ghost" size="sm" type="button" style={{ "--home-skill-bar": editBar.color } as CSSProperties} disabled={preference.isLoading} onClick={() => {
      save.reset()
      setDraft([...selected])
    }}>编辑常用技能</Button>
    <Dialog open={draft !== null} onOpenChange={(open) => { if (!open && !save.isPending) setDraft(null) }}>
      <DialogContent>
        <DialogHeader><DialogTitle>我的常用技能（最多 12 个）</DialogTitle></DialogHeader>
        {draft && <HomeSuggestionPicker items={items} selected={draft} onChange={setDraft} />}
        {catalogUnavailable && retryHint}
        {save.isError && <p role="alert" className="text-sm text-destructive">保存失败，请重试</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={save.isPending} onClick={() => save.mutate(null)}>恢复单位默认</Button>
          <Button type="button" disabled={save.isPending || installed.isPending || market.isPending || (catalogUnavailable && Boolean(draft?.length))} onClick={() => save.mutate(draft)}>保存</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </section>
}

export function HomeSuggestions({ scenarios, onSelectSkill, onUseCase, onPreviewCase }: {
  scenarios: ReactNode
  onSelectSkill: (skill: HomeSkill) => void
  onUseCase: (item: HomeCase) => void
  onPreviewCase: (prompt: string | null) => void
}) {
  const home = usePackProfileStore((state) => state.profile?.home)
  const hidden = usePackProfileStore((state) => state.profile?.hidden.includes("home.suggestions"))
  const userId = useAuthStore((state) => state.user?.id)
  if (hidden) return null
  if (home?.content === "skills") return userId ? <QuickSkills key={userId} userId={userId} featured={home.featured_skills ?? []} onSelect={onSelectSkill} /> : null
  if (home?.content === "cases") return <Suspense fallback={null}>
    <HomeCaseCards ids={home.cases ?? []} onUse={onUseCase} onPreview={onPreviewCase} />
  </Suspense>
  return scenarios
}
