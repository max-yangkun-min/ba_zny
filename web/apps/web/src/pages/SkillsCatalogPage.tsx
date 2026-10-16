import { useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, Plus, Search, Sparkles } from "lucide-react"
import { useLocation } from "wouter"
import { skillsApi } from "@/agent"
import { toast } from "sonner"
import { storeSkillCards, type SkillCardModel } from "@/lib/skill-cards"
import { cn } from "@/lib/utils"

export function SkillsCatalogPage() {
  return (
    <main className="h-full min-w-0 overflow-y-auto bg-[hsl(var(--background))]">
      <div className="mx-auto max-w-5xl px-8 py-9">
        <SkillsCatalogContent />
      </div>
    </main>
  )
}

type InstallFilter = "all" | "installed" | "not-installed"

export function SkillsCatalogContent() {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const [keyword, setKeyword] = useState("")
  const [installFilter, setInstallFilter] = useState<InstallFilter>("all")

  const storeQuery = useQuery({
    queryKey: ["bladehub-store-skills"],
    queryFn: ({ signal }) => skillsApi.listStoreSkills({ signal }),
    staleTime: 30_000,
  })
  const skills = useMemo(() => storeSkillCards(storeQuery.data?.skills ?? []), [storeQuery.data])
  const storeTotal = storeQuery.data?.total ?? 0
  const truncated = storeTotal > (storeQuery.data?.skills.length ?? 0)
  const filtered = useMemo(() => {
    const query = keyword.trim().toLowerCase()
    return skills.filter((skill) => {
      if (installFilter === "installed" && skill.installed !== true) return false
      if (installFilter === "not-installed" && skill.installed !== false) return false
      if (!query) return true
      return `${skill.id} ${skill.name} ${skill.description} ${skill.source}`
        .toLowerCase()
        .includes(query)
    })
  }, [skills, keyword, installFilter])

  const loading = storeQuery.isPending
  const failed = storeQuery.isError || storeQuery.data?.ok === false
  const retryAll = () => {
    void storeQuery.refetch()
  }

  const installMutation = useMutation({
    mutationFn: (skillId: string) => skillsApi.installStoreSkill(skillId),
  })
  const openSkill = (skill: SkillCardModel) => {
    const goChat = (installedNow: boolean) =>
      navigate(
        `/chat?skill=${encodeURIComponent(skill.id)}&skill_name=${encodeURIComponent(skill.name)}&installed=${installedNow ? "1" : "0"}`,
      )
    if (skill.installed !== false) {
      goChat(true)
      return
    }
    installMutation.mutate(skill.id, {
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: ["bladehub-store-skills"] })
        void queryClient.invalidateQueries({ queryKey: ["bladehub-installed-skills"] })
        goChat(true)
      },
      onError: () => {
        toast.error(`「${skill.name}」安装失败，请稍后重试`)
      },
    })
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3 sm:gap-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <h1 className="text-[22px] font-semibold text-[hsl(var(--foreground))]">技能</h1>
          <p className="text-[13px] text-[hsl(var(--muted-foreground))]">
            团队沉淀的工作方法；点一个直接开始，或在对话中输入 / 随时调用
          </p>
        </div>
        <div className="order-last flex w-full items-center gap-2 rounded-[10px] border border-[hsl(var(--swf-border-strong))] bg-[hsl(var(--card))] px-3 py-2 sm:order-none sm:w-auto">
          <Search size={14} className="text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
          <input
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索技能"
            className="w-full bg-transparent text-[13px] text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))] sm:w-36"
          />
        </div>
        <button
          type="button"
          onClick={() => navigate("/studio/skill-editor")}
          className="flex shrink-0 items-center gap-1.5 rounded-[10px] bg-[hsl(var(--primary))] px-3.5 py-2 text-[13px] text-[hsl(var(--primary-foreground))]"
        >
          <Plus size={14} aria-hidden="true" />
          新建技能
        </button>
      </div>

      <div className="flex items-center gap-1 self-start rounded-[10px] bg-[hsl(var(--muted))] p-1 w-fit">
        {(
          [
            { id: "all", label: "全部" },
            { id: "installed", label: "已安装" },
            { id: "not-installed", label: "未安装" },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setInstallFilter(item.id)}
            className={cn(
              "rounded-[8px] px-3 py-1 text-[12.5px] transition-colors",
              installFilter === item.id
                ? "bg-[hsl(var(--card))] font-medium text-[hsl(var(--foreground))] shadow-[var(--swf-shadow-raised)]"
                : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]",
            )}
          >
            {item.label}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, index) => (
            <div
              key={`skill-skeleton-${index}`}
              className="h-[128px] animate-pulse rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]"
              aria-hidden="true"
            />
          ))}
        </div>
      ) : failed ? (
        <div className="space-y-2 text-sm text-[hsl(var(--muted-foreground))]">
          <p>技能商店暂时连不上</p>
          <button
            type="button"
            onClick={retryAll}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1 text-[hsl(var(--foreground))]"
          >
            重试
          </button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[hsl(var(--swf-border-strong))] px-6 py-14 text-center">
          <Sparkles size={22} className="mx-auto text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
          <p className="mt-3 text-sm font-medium text-[hsl(var(--foreground))]">
            {keyword.trim() || installFilter !== "all" ? "没有匹配的技能" : "技能商店还是空的"}
          </p>
          <p className="mt-1 text-[13px] text-[hsl(var(--muted-foreground))]">
            {keyword.trim() || installFilter !== "all"
              ? truncated
                ? `换个关键词或筛选试试；商店共 ${storeTotal} 个技能、这里只加载了前 ${skills.length} 个，要找的可能在未加载部分（可在对话里用 / 搜索）`
                : "换个关键词或筛选试试"
              : "点右上角新建一个技能"}
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {truncated ? (
            <p className="rounded-md bg-[hsl(var(--swf-warning-soft))] px-3 py-2 text-[12.5px] text-[hsl(var(--swf-warning))]">
              技能商店共 {storeTotal} 个，这里只展示前 {skills.length} 个——搜不到的技能可在对话里用 / 搜索。
            </p>
          ) : null}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((skill) => (
            <SkillCard
              key={skill.id}
              skill={skill}
              installing={installMutation.isPending && installMutation.variables === skill.id}
              disabled={installMutation.isPending}
              onUse={() => openSkill(skill)}
            />
          ))}
          </div>
        </div>
      )}
    </div>
  )
}

function SkillCard({
  skill,
  installing,
  disabled,
  onUse,
}: {
  skill: SkillCardModel
  installing: boolean
  disabled: boolean
  onUse: () => void
}) {
  return (
    <button
      type="button"
      onClick={onUse}
      disabled={disabled}
      title={`在对话中使用「${skill.name}」`}
      className="group flex flex-col gap-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-[18px] text-left transition-colors hover:border-[hsl(var(--swf-border-strong))] hover:bg-[hsl(var(--accent)/0.4)] disabled:opacity-60"
    >
      <div className="flex w-full items-center gap-2.5">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-[hsl(var(--muted))]">
          <Sparkles size={17} aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1 truncate text-[15px] font-semibold text-[hsl(var(--foreground))]">
          {skill.name}
        </span>
        <span className="shrink-0 rounded-full bg-[hsl(var(--muted))] px-2 py-0.5 text-[11px] text-[hsl(var(--muted-foreground))]">
          {skill.source}
        </span>
        {skill.installed !== null ? (
          <span
            className={cn(
              "shrink-0 rounded-full px-2 py-0.5 text-[11px] ring-1",
              skill.installed
                ? "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))] ring-[hsl(var(--swf-success)/0.3)]"
                : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))] ring-[hsl(var(--border))]",
            )}
          >
            {skill.installed ? "已安装" : "未安装"}
          </span>
        ) : null}
      </div>
      <p className="line-clamp-2 min-h-[2.5em] w-full text-[13px] leading-relaxed text-[hsl(var(--muted-foreground))]">
        {skill.description.trim() || "暂无描述"}
      </p>
      <span className="flex w-full items-center justify-end gap-1 text-[12px] text-[hsl(var(--muted-foreground))] transition-colors group-hover:text-[hsl(var(--foreground))]">
        {installing ? (
          <Loader2 size={12} className="animate-spin" aria-hidden="true" />
        ) : (
          <Sparkles size={12} aria-hidden="true" />
        )}
        {installing ? "安装中…" : skill.installed === false ? "安装并使用" : "去使用"}
      </span>
    </button>
  )
}
