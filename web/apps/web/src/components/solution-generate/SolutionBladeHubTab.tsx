import { apiFetch, skillsApi } from "@/agent"
import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Cloud, Loader2, Search } from "lucide-react"
import { useMemo, useState } from "react"
import { toast } from "sonner"
import { usePlatformServiceUrl } from "@/lib/platform-endpoints"
import { queryKeys } from "@/lib/query-keys"
import { useSkillLibraryStore } from "./skill-library-store"
import { invalidateSolutionSkillLists } from "./solution-skill-list"

// ===== Tab 4: BladeHub =====

type BladeHubSkill = {
  id: string
  name: string
  description: string
  org: string
}

export function SolutionBladeHubTab({ sessionId }: { sessionId: string }) {
  const hubUrl = usePlatformServiceUrl("hub")
  const [searchQuery, setSearchQuery] = useState("")
  const [importing, setImporting] = useState<string | null>(null)
  // 切到其他 tab 时 BladeHubTab 会卸载，importedSkills 必须放在 store 里才能跨 tab 保留
  const importedSkills = useSkillLibraryStore(
    (s) => s.importedSkillsBySession[sessionId],
  )
  const markSkillImported = useSkillLibraryStore((s) => s.markSkillImported)
  const unmarkSkillImported = useSkillLibraryStore((s) => s.unmarkSkillImported)
  const [cancelling, setCancelling] = useState<string | null>(null)
  const queryClient = useQueryClient()
  const { confirm, dialog } = useConfirmDialog()

  // 打开 Tab 就加载用户**已安装**的 skill（跟主页 SkillStatusBar 的数据源一致）。
  // 不展示 hub 上所有 skill——用户没 star/install 的不能直接拿来用。
  // 用 SDK 的 skillsApi.listInstalledRegistrySkills 跟其他地方保持一致；
  // 后端透传 skill_registry 的 /api/me/skills（已 star 列表）。
  const { data: allSkills, isLoading, error, refetch } = useQuery({
    queryKey: queryKeys.skills.bladehubInstalled,
    queryFn: skillsApi.listInstalledRegistrySkills,
    staleTime: 30_000,
  })

  // 转成展示用的轻量结构
  const displaySkills = useMemo<BladeHubSkill[]>(() => {
    return (allSkills || []).map((s) => {
      const id = s.id || s.name || ""
      return {
        id,
        // 必须用 display_name（中文名），跟 BladeHub (skill_registry) 列表一致；
        // 退到 name（拼音 slug）只在老版本 bh 不返回 display_name 时生效。
        name: s.display_name || s.name || id,
        description: s.description || "",
        org: s.org_display_name || (id.includes("/") ? id.split("/")[0] : "local"),
      }
    })
  }, [allSkills])

  // 搜索框当作客户端过滤
  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return displaySkills
    return displaySkills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q) ||
        s.org.toLowerCase().includes(q),
    )
  }, [displaySkills, searchQuery])

  const handleImport = async (skill: BladeHubSkill) => {
    // 二次确认：避免误点导致覆盖 solution_name/skills/ 下同名目录
    const ok = await confirm({
      title: `确定把「${skill.name}」从 BladeHub 导入到当前 Solution 的 solution_name/skills/ 吗？`,
      description: (
        <span className="whitespace-pre-line">{`源：${skill.id}（${skill.org}）\n目标文件夹：${skill.name}\n\n若目标目录已存在将被覆盖。`}</span>
      ),
      confirmText: "导入",
    })
    if (!ok) return
    setImporting(skill.id)
    try {
      const resp = await apiFetch<{
        success?: boolean
        skill_id?: string
        display_name?: string
        dir_name?: string
        target_path?: string
        description?: string
      }>(`/api/sessions/${encodeURIComponent(sessionId)}/solution-import-skill`, {
        method: "POST",
        body: JSON.stringify({ skill_id: skill.id }),
      })
      if (resp?.dir_name) {
        markSkillImported(sessionId, skill.id, resp.dir_name)
        console.info(`Imported skill to ${resp.target_path} (dir_name=${resp.dir_name})`)
      }
      invalidateSolutionSkillLists(queryClient, sessionId)
    } catch (err) {
      console.error("Import failed:", err)
      const message = err instanceof Error ? err.message : String(err)
      toast.error(`导入失败：${message}`)
    } finally {
      setImporting(null)
    }
  }

  const handleCancelImport = async (skill: BladeHubSkill) => {
    const dirName = importedSkills?.[skill.id]
    if (!dirName) return
    const ok = await confirm({
      title: "确定撤销导入？",
      description: (
        <span className="whitespace-pre-line">{`会把 solution_name/skills/${dirName}/ 整个目录删掉。\n（对应 BladeHub 上的 star 状态不会被影响）`}</span>
      ),
      confirmText: "撤销导入",
      destructive: true,
    })
    if (!ok) return
    setCancelling(skill.id)
    try {
      const resp = await apiFetch<{ success?: boolean; deleted?: boolean }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/solution-cancel-import`,
        {
          method: "POST",
          body: JSON.stringify({ dir_name: dirName }),
        },
      )
      if (resp?.deleted) {
        unmarkSkillImported(sessionId, skill.id)
      }
      invalidateSolutionSkillLists(queryClient, sessionId)
    } catch (err) {
      console.error("Cancel import failed:", err)
      const message = err instanceof Error ? err.message : String(err)
      toast.error(`撤销失败：${message}`)
    } finally {
      setCancelling(null)
    }
  }

  return (
    <div className="p-3">
      {dialog}
      {/* 搜索 + 刷新 */}
      <div className="mb-3 flex gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" size={14} />
          <input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="筛选 BladeHub 技能..."
            className="h-9 w-full rounded-md border border-border bg-background pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
          />
        </div>
        <button
          type="button"
          onClick={() => refetch()}
          disabled={isLoading}
          className="shrink-0 rounded-md border border-border bg-background px-3 text-xs text-muted-foreground transition-colors hover:bg-accent disabled:opacity-50"
          title="刷新"
        >
          {isLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "刷新"}
        </button>
      </div>

      {/* 加载 / 错误 / 列表 */}
      {isLoading ? (
        <div className="flex items-center justify-center p-8">
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        </div>
      ) : error ? (
        <div className="rounded-lg border border-red-500/30 bg-red-500/5 p-3 text-xs text-red-400">
          加载失败：{String((error as Error)?.message || error)}
          <br />
          <span className="text-[10px] opacity-70">
            {hubUrl ? `检查是否已登录，或 BladeHub 服务 ${hubUrl} 是否可访问` : "BladeHub 服务地址未配置"}
          </span>
        </div>
      ) : !displaySkills || displaySkills.length === 0 ? (
        <div className="p-4 text-center text-xs text-muted-foreground">
          你还没在 BladeHub 安装任何技能
          <br />
          {hubUrl ? (
            <a
              href={hubUrl}
              target="_blank"
              rel="noreferrer"
              className="text-[10px] text-primary hover:underline"
            >
              去 BladeHub 安装技能后即可使用
            </a>
          ) : (
            <span className="text-[10px] opacity-70">BladeHub 服务地址未配置</span>
          )}
        </div>
      ) : (
        <>
          <div className="mb-2 text-[10px] text-[hsl(var(--muted-foreground))/70]">
            {searchQuery.trim()
              ? `匹配 ${filtered.length} / ${displaySkills.length} 个已安装技能`
              : `共 ${displaySkills.length} 个已安装技能`}
          </div>
          <div className="space-y-2">
            {filtered.map((skill) => (
              <div
                key={skill.id}
                className="flex items-start gap-3 rounded-lg border border-border bg-card p-3"
              >
                <Cloud size={14} className="mt-0.5 shrink-0 text-blue-400" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-foreground">
                    {skill.name}
                  </div>
                  {skill.description && (
                    <div className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                      {skill.description}
                    </div>
                  )}
                  <div className="mt-0.5 truncate text-[10px] text-[hsl(var(--muted-foreground))/60]">
                    {skill.org} · {skill.id}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (importedSkills?.[skill.id]) {
                      handleCancelImport(skill)
                    } else {
                      handleImport(skill)
                    }
                  }}
                  disabled={importing === skill.id || cancelling === skill.id}
                  className={
                    importedSkills?.[skill.id]
                      ? "shrink-0 rounded-md bg-blue-500/15 px-2.5 py-1 text-xs text-blue-400 transition-colors hover:bg-blue-500/25 disabled:opacity-50"
                      : "shrink-0 rounded-md bg-emerald-500/15 px-2.5 py-1 text-xs text-emerald-400 transition-colors hover:bg-emerald-500/25 disabled:opacity-50"
                  }
                >
                  {importing === skill.id || cancelling === skill.id ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : importedSkills?.[skill.id] ? (
                    "取消导入"
                  ) : (
                    "导入"
                  )}
                </button>
              </div>
            ))}
            {filtered.length === 0 && (
              <div className="p-4 text-center text-xs text-muted-foreground">
                未找到匹配技能
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
