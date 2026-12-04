import { lazy, Suspense, useState, type ReactNode } from "react"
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
  })
  const market = useQuery({
    queryKey: queryKeys.skills.bladehubCatalogSorted(userId, "mix"),
    queryFn: ({ signal }) => listStoreSkills({ signal }, "mix"),
    staleTime: 30_000,
  })
  const catalogUnavailable = installed.isError || market.isError || market.data?.ok === false
  const personal = preference.data?.personal
  const selected = personal?.length ? personal : featured
  const available = new Map<string, HomeSkill>()
  for (const skill of market.data?.skills ?? []) {
    available.set(skill.id, {
      id: skill.id, name: skill.display_name?.trim() || skill.name,
      description: skill.description ?? "", installed: skill.is_installed === true,
    })
  }
  for (const skill of installed.data ?? []) {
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

  return <section aria-label="首页常用技能" className="flex w-full flex-wrap items-center justify-center gap-2">
    {selected.map((id) => {
      const skill = available.get(id)
      return skill && <Button key={id} variant="outline" size="sm" type="button" disabled={install.isPending || (!skill.installed && installed.isPending)}
        onClick={() => {
          if (skill.installed) onSelect(skill)
          else install.mutate(skill)
        }}>{skill.name}{!skill.installed && " · 安装并使用"}</Button>
    })}
    {install.isError && <p role="alert" className="text-sm text-destructive">技能安装失败，请稍后重试</p>}
    <Button variant="ghost" size="sm" type="button" disabled={preference.isLoading} onClick={() => {
      save.reset()
      setDraft([...selected])
    }}>编辑常用技能</Button>
    <Dialog open={draft !== null} onOpenChange={(open) => { if (!open && !save.isPending) setDraft(null) }}>
      <DialogContent>
        <DialogHeader><DialogTitle>我的常用技能（最多 4 个）</DialogTitle></DialogHeader>
        {draft && <HomeSuggestionPicker items={items} selected={draft} onChange={setDraft} />}
        {catalogUnavailable && <p role="alert" className="text-sm text-destructive">技能列表暂不可用</p>}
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
