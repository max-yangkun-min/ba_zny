import { useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Plus, Search, Sparkles } from "lucide-react"
import { useLocation } from "wouter"
import { skillsApi } from "@/agent"
import { useSkills } from "@/agent/hooks/use-skills"
import { useGlobalSkillStats } from "@/agent/hooks/use-global-skill-stats"
import { mergeSkillCards, type SkillCardModel } from "@/lib/skill-cards"
import { UnifiedShell } from "../components/layout/UnifiedShell"
import { useSidebarPreference } from "../components/layout/use-sidebar-preference"

/**
 * 技能页：团队可用技能的极简目录（数据 = 能力中心已安装 + 本地内置，只读）。
 * 定位是"看到有哪些工作方法、点一下直接开始"，管理与编辑留在技能编辑器。
 * 命名带 Catalog 是为了避开 components/studio/skills/SkillsPage.tsx（技能编辑
 * 会话落地页）这个既有的同名组件。
 */
export function SkillsCatalogPage() {
  const {
    isCompactScreen,
    sidebarMode,
    desktopSidebarMode,
    desktopSidebarExpandedSize,
    handleSidebarModeChange,
    handleSidebarExpandedSizeChange,
  } = useSidebarPreference()

  return (
    <UnifiedShell
      variant="inner"
      showHeader={false}
      // 窄屏传实时 sidebarMode 的理由同 KnowledgeBasesPage：受控值不同步会让
      // 侧栏塌成不可用窄缝、汉堡按钮不出现。
      sidebarMode={isCompactScreen ? sidebarMode : desktopSidebarMode}
      desktopSidebarMode={desktopSidebarMode}
      desktopSidebarExpandedSize={desktopSidebarExpandedSize}
      onSidebarModeChange={handleSidebarModeChange}
      onSidebarExpandedSizeChange={handleSidebarExpandedSizeChange}
    >
      <main className="h-full min-w-0 overflow-y-auto bg-[hsl(var(--background))]">
        <div className="mx-auto max-w-5xl px-8 py-9">
          <SkillsCatalogContent />
        </div>
      </main>
    </UnifiedShell>
  )
}

export function SkillsCatalogContent() {
  const [, navigate] = useLocation()
  const [keyword, setKeyword] = useState("")

  const installedQuery = useQuery({
    queryKey: ["bladehub-installed-skills"],
    queryFn: ({ signal }) => skillsApi.listInstalledRegistrySkills({ signal }),
    staleTime: 30_000,
  })
  const localSkills = useSkills()
  const stats = useGlobalSkillStats()

  const skills = useMemo(
    () => mergeSkillCards(installedQuery.data ?? [], localSkills.data),
    [installedQuery.data, localSkills.data],
  )
  const filtered = useMemo(() => {
    const query = keyword.trim().toLowerCase()
    if (!query) return skills
    return skills.filter((skill) =>
      `${skill.id} ${skill.name} ${skill.description} ${skill.source}`.toLowerCase().includes(query),
    )
  }, [skills, keyword])

  const loading = installedQuery.isPending || localSkills.loading
  // 两个来源都失败才算页面失败；只挂一个时用拿得到的那半继续渲染，并给出提示。
  const failed = installedQuery.isError && Boolean(localSkills.error)
  const partialFailed = !failed && (installedQuery.isError || Boolean(localSkills.error))
  const retryAll = () => {
    void installedQuery.refetch()
    void localSkills.refetch()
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
          <p>技能列表暂时无法读取</p>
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
            {keyword.trim() ? "没有匹配的技能" : "还没有可用的技能"}
          </p>
          <p className="mt-1 text-[13px] text-[hsl(var(--muted-foreground))]">
            {keyword.trim()
              ? "换个关键词试试"
              : stats.data.remote_configured && !stats.data.remote_connected
                ? "技能商店暂时连不上，稍后再来看看"
                : "从技能商店安装，或点右上角新建一个"}
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {partialFailed ? (
            <p className="flex items-center gap-2 rounded-md bg-[hsl(var(--swf-warning-soft))] px-3 py-2 text-[12.5px] text-[hsl(var(--swf-warning))]">
              部分技能来源暂时读不到，下面只展示了能读到的那部分。
              <button type="button" onClick={retryAll} className="underline">
                重试
              </button>
            </p>
          ) : null}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {filtered.map((skill) => (
              <SkillCard
                key={skill.id}
                skill={skill}
                onUse={() =>
                  navigate(
                    `/chat?skill=${encodeURIComponent(skill.id)}&skill_name=${encodeURIComponent(skill.name)}&local=${skill.local ? "1" : "0"}`,
                  )
                }
              />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function SkillCard({ skill, onUse }: { skill: SkillCardModel; onUse: () => void }) {
  return (
    <button
      type="button"
      onClick={onUse}
      title={`在对话中使用「${skill.name}」`}
      className="group flex flex-col gap-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-[18px] text-left transition-colors hover:border-[hsl(var(--swf-border-strong))] hover:bg-[hsl(var(--accent)/0.4)]"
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
      </div>
      <p className="line-clamp-2 min-h-[2.5em] w-full text-[13px] leading-relaxed text-[hsl(var(--muted-foreground))]">
        {skill.description.trim() || "暂无描述"}
      </p>
      <span className="flex w-full items-center justify-end gap-1 text-[12px] text-[hsl(var(--muted-foreground))] transition-colors group-hover:text-[hsl(var(--foreground))]">
        <Sparkles size={12} aria-hidden="true" />
        去使用
      </span>
    </button>
  )
}
