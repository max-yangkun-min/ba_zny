import { apiFetch, apiFetchText } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { ChevronDown, FileText, Folder, FolderTree, Layout, Loader2, Play, Users, Wrench } from "lucide-react"
import { useState } from "react"
import yaml from "js-yaml"
import { parseSkillFrontmatter } from "./solution-utils"

interface SolutionYaml {
  id?: string
  name?: string
  version?: string
  description?: string
  layout_type?: string
  initial_mode?: string
  skill_tools_enabled?: boolean
  imported_skills?: string[]
  roles?: string[]
  [key: string]: unknown
}

interface SolutionVisualizationProps {
  sessionId: string
}

function LayoutBadge({ layout }: { layout: string }) {
  const colors: Record<string, string> = {
    default: "bg-blue-500/15 text-blue-400 border-blue-500/25",
    "solution-editor": "bg-purple-500/15 text-purple-400 border-purple-500/25",
    "blade-coa": "bg-orange-500/15 text-orange-400 border-orange-500/25",
  }
  const cls = colors[layout] || "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))] border-[hsl(var(--border))]"
  return (
    <span className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs ${cls}`}>
      <Layout size={10} />
      {layout}
    </span>
  )
}

function ModeBadge({ mode }: { mode: string }) {
  const colors: Record<string, string> = {
    executing: "bg-emerald-500/15 text-emerald-400 border-emerald-500/25",
    planning: "bg-amber-500/15 text-amber-400 border-amber-500/25",
  }
  const cls = colors[mode] || "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))] border-[hsl(var(--border))]"
  return (
    <span className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs ${cls}`}>
      <Play size={10} />
      {mode}
    </span>
  )
}

function SectionCard({ title, icon: Icon, color, children }: {
  title: string
  icon: typeof FileText
  color: string
  children: React.ReactNode
}) {
  return (
    <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
      <h3 className={`mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.12em] ${color}`}>
        <Icon size={13} />
        {title}
      </h3>
      {children}
    </div>
  )
}

type LsEntry = { name: string; path: string; is_dir: boolean; created_at?: number }

type SolutionTreeNode = {
  name: string
  isDir: boolean
  children: SolutionTreeNode[]
  isLoading?: boolean
  loadError?: boolean
}

function useSolutionTree(sessionId: string | undefined, rootDir = "solution_name") {
  const rootQuery = useQuery({
    queryKey: ["solution-tree", sessionId, rootDir],
    queryFn: async () => {
      if (!sessionId) return [] as LsEntry[]
      return await apiFetch<LsEntry[]>(
        `/api/sessions/${encodeURIComponent(sessionId)}/ls/${rootDir}`,
      )
    },
    enabled: !!sessionId,
  })

  const subDirs = (rootQuery.data ?? []).filter((e) => e.is_dir).map((e) => e.name)
  const skillsQuery = useQuery({
    queryKey: ["solution-tree", sessionId, rootDir, "skills"],
    queryFn: async () => {
      if (!sessionId) return [] as LsEntry[]
      return await apiFetch<LsEntry[]>(
        `/api/sessions/${encodeURIComponent(sessionId)}/ls/${rootDir}/skills`,
      )
    },
    enabled: !!sessionId && subDirs.includes("skills"),
  })
  const rolesQuery = useQuery({
    queryKey: ["solution-tree", sessionId, rootDir, "roles"],
    queryFn: async () => {
      if (!sessionId) return [] as LsEntry[]
      return await apiFetch<LsEntry[]>(
        `/api/sessions/${encodeURIComponent(sessionId)}/ls/${rootDir}/roles`,
      )
    },
    enabled: !!sessionId && subDirs.includes("roles"),
  })

  function buildNode(name: string, isDir: boolean, children: SolutionTreeNode[] = []): SolutionTreeNode {
    return { name, isDir, children }
  }

  const rootChildren: SolutionTreeNode[] = (rootQuery.data ?? []).map((entry) => {
    if (!entry.is_dir) return buildNode(entry.name, false, [])
    if (entry.name === "skills") {
      if (skillsQuery.isLoading) {
        return buildNode("skills", true, [{ name: "加载中…", isDir: false, children: [] }])
      }
      const skillsChildren = (skillsQuery.data ?? []).map((sub) =>
        sub.is_dir ? buildNode(`${sub.name}/`, true, []) : buildNode(sub.name, false, []),
      )
      return buildNode("skills/", true, skillsChildren)
    }
    if (entry.name === "roles") {
      if (rolesQuery.isLoading) {
        return buildNode("roles", true, [{ name: "加载中…", isDir: false, children: [] }])
      }
      const rolesChildren = (rolesQuery.data ?? []).map((roleEntry) => {
        if (!roleEntry.is_dir) return buildNode(roleEntry.name, false, [])
        return buildNode(`${roleEntry.name}/`, true, [
          buildNode("role.yaml", false, []),
          buildNode("AGENTS.md.j2", false, []),
          buildNode("init/", true, []),
        ])
      })
      return buildNode("roles/", true, rolesChildren)
    }
    return buildNode(`${entry.name}/`, true, [])
  })

  return {
    node: { name: `${rootDir}/`, isDir: true, children: rootChildren },
    isLoading: rootQuery.isLoading,
    loadError: rootQuery.isError ?? false,
    isEmpty: !rootQuery.isLoading && (rootQuery.data?.length ?? 0) === 0,
  }
}

function TreeNodeView({ node, depth = 0 }: { node: SolutionTreeNode; depth?: number }) {
  const [collapsed, setCollapsed] = useState(false)
  const hasChildren = node.children.length > 0

  const colorFor = (n: string) => {
    if (n === "solution.yaml" || n.endsWith("role.yaml")) return "text-emerald-400"
    if (n.endsWith(".md") || n.endsWith(".md.j2") || n.endsWith(".j2")) return "text-cyan-400"
    if (n.endsWith(".json")) return "text-amber-400"
    if (n.endsWith(".sh")) return "text-pink-400"
    return "text-[hsl(var(--muted-foreground))]"
  }

  const displayName = node.name.replace(/\/$/, "")

  return (
    <>
      <div
        className="flex items-center gap-1 cursor-pointer hover:bg-[hsl(var(--muted))]/50 rounded px-1 py-0.5"
        style={{ paddingLeft: `${depth * 24}px` }}
        onClick={() => { if (hasChildren) setCollapsed((v) => !v) }}
        onKeyDown={(e) => { if (e.key === "Enter" && hasChildren) setCollapsed((v) => !v) }}
        role={hasChildren ? "button" : undefined}
        tabIndex={hasChildren ? 0 : undefined}
      >
        {hasChildren ? (
          <ChevronDown
            size={11}
            className={`shrink-0 text-[hsl(var(--muted-foreground))] transition-transform ${collapsed ? "-rotate-90" : ""}`}
          />
        ) : (
          <span className="inline-block w-[11px]" />
        )}
        {node.isDir ? (
          <Folder size={13} className="shrink-0 text-blue-400" />
        ) : (
          <FileText size={13} className={`shrink-0 ${colorFor(node.name)}`} />
        )}
        <span className={`text-xs ${node.isDir ? "font-medium text-blue-400" : colorFor(node.name)}`}>
          {displayName}
          {node.isDir && "/"}
        </span>
      </div>
      {hasChildren && !collapsed && (
        <div className="border-l-2 border-[hsl(var(--border))/0.3]" style={{ marginLeft: `${depth * 24 + 24}px` }}>
          {node.children.map((child, i) => (
            <TreeNodeView key={`${depth}-${child.name}-${i}`} node={child} depth={0} />
          ))}
        </div>
      )}
    </>
  )
}

export function SolutionVisualization({ sessionId }: SolutionVisualizationProps) {
  const [expandedRoles, setExpandedRoles] = useState<Set<string>>(new Set())

  const { data: solutionYamlContent, isLoading: yamlLoading } = useQuery({
    queryKey: ["solution-visualization", sessionId, "solution-yaml"],
    queryFn: async () => {
      try {
        return await apiFetchText(
          `/api/sessions/${encodeURIComponent(sessionId)}/files/solution_name/solution.yaml`,
        )
      } catch { return null }
    },
    enabled: !!sessionId,
  })

  // 提前解析 solution.yaml，下面的 query 都通过 closure 用到 parsedYaml / importedSkillsFromYaml
  // 注意：必须放在所有 query 声明之前，否则 queryFn 闭包会在 TDZ 里读到 `parsedYaml`
  let parsedYaml: SolutionYaml | null = null
  if (solutionYamlContent) {
    try {
      parsedYaml = yaml.load(solutionYamlContent) as SolutionYaml
    } catch {
      parsedYaml = null
    }
  }
  const importedSkillsFromYaml = Array.isArray(parsedYaml?.imported_skills)
    ? parsedYaml!.imported_skills
    : []

  // 获取所有角色的 AGENTS.md.j2 内容
  // 即使 Solution 没在 solution.yaml 显式声明 roles，也要探测磁盘上有没有 roles/default/AGENTS.md.j2
  // （兼容"老 Solution"或单角色 default 场景，不在角色定义里漏掉）
  const { data: rolesData, isLoading: rolesLoading } = useQuery({
    queryKey: ["solution-visualization", sessionId, "roles-agents"],
    queryFn: async () => {
      const declaredRoles =
        parsedYaml?.roles && Array.isArray(parsedYaml.roles) && parsedYaml.roles.length > 0
          ? parsedYaml.roles
          : ["default"]
      const results = await Promise.all(
        declaredRoles.map(async (role) => {
          try {
            const text = await apiFetchText(
              `/api/sessions/${encodeURIComponent(sessionId)}/files/solution_name/roles/${encodeURIComponent(role)}/AGENTS.md.j2`,
            )
            return { role, content: text }
          } catch {
            try {
              const text = await apiFetchText(
                `/api/sessions/${encodeURIComponent(sessionId)}/files/solution_name/roles/${encodeURIComponent(role)}/AGENTS.md`,
              )
              return { role, content: text }
            } catch {
              return { role, content: null }
            }
          }
        }),
      )
      return results
    },
    enabled: !!sessionId && !!solutionYamlContent,
  })

  // 技能概览数据：列出 solution_name/skills/ 下每个 skill 的目录 + frontmatter
  // 用于在角色定义和 solution.yaml 之间展示「这个 Solution 提供了哪些能力」
  const { data: skillsOverview, isLoading: skillsLoading } = useQuery({
    queryKey: ["solution-visualization", sessionId, "skills-overview"],
    queryFn: async () => {
      const entries = await apiFetch<Array<{ name: string; is_dir: boolean }>>(
        `/api/sessions/${encodeURIComponent(sessionId)}/ls/solution_name/skills`,
      )
      const skillDirs = entries
        .filter((e) => e.is_dir && e.name !== "__pending__")
        .map((e) => e.name)
      const importedSet = new Set(importedSkillsFromYaml)
      return await Promise.all(
        skillDirs.map(async (id) => {
          try {
            const md = await apiFetchText(
              `/api/sessions/${encodeURIComponent(sessionId)}/files/solution_name/skills/${encodeURIComponent(id)}/SKILL.md`,
            )
            const fm = parseSkillFrontmatter(md)
            return {
              id,
              name: fm.name || id,
              description: fm.description,
              source: importedSet.has(id) ? ("imported" as const) : ("local" as const),
              error: !fm.name && !fm.description,
            }
          } catch {
            return { id, name: id, description: "", source: importedSet.has(id) ? ("imported" as const) : ("local" as const), error: true }
          }
        }),
      )
    },
    enabled: !!sessionId && !!solutionYamlContent,
  })

  const isLoading = yamlLoading || rolesLoading || skillsLoading
  const solutionTree = useSolutionTree(sessionId, "solution_name")

  const toggleRole = (role: string) => {
    setExpandedRoles((prev) => {
      const next = new Set(prev)
      if (next.has(role)) next.delete(role)
      else next.add(role)
      return next
    })
  }

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center p-8">
        <Loader2 className="animate-spin text-[hsl(var(--muted-foreground))]" size={20} />
      </div>
    )
  }

  if (!parsedYaml) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]">
          <FileText size={18} />
        </div>
        <div>
          <p className="text-sm font-medium text-[hsl(var(--foreground))]">solution.yaml 还未创建</p>
          <p className="mt-1 max-w-xs text-xs text-[hsl(var(--muted-foreground))]">
            在对话里告诉助手你的需求创建 Solution
          </p>
        </div>
      </div>
    )
  }

  const roles = Array.isArray(parsedYaml.roles) ? parsedYaml.roles : typeof parsedYaml.roles === "string" ? [parsedYaml.roles] : ["default"]

  return (
    <div className="h-full min-h-0 overflow-y-auto p-4">
      <div className="mx-auto max-w-2xl space-y-4">
        {/* Header card */}
        <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5 shadow-sm">
          <div className="flex items-start gap-4">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-purple-500/15 text-purple-400">
              <Layout size={22} />
            </div>
            <div className="min-w-0 flex-1">
              <h1 className="text-lg font-semibold text-[hsl(var(--foreground))]">
                {parsedYaml.name || parsedYaml.id || "未命名 Solution"}
              </h1>
              {parsedYaml.description && (
                <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">{parsedYaml.description}</p>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                {parsedYaml.id && (
                  <span className="rounded-md bg-[hsl(var(--muted))] px-2 py-0.5 text-xs text-[hsl(var(--muted-foreground))]">
                    {parsedYaml.id}
                  </span>
                )}
                {parsedYaml.version && (
                  <span className="rounded-md bg-[hsl(var(--muted))] px-2 py-0.5 text-xs text-[hsl(var(--muted-foreground))]">
                    v{parsedYaml.version}
                  </span>
                )}
                {parsedYaml.layout_type && <LayoutBadge layout={parsedYaml.layout_type} />}
                {parsedYaml.initial_mode && <ModeBadge mode={parsedYaml.initial_mode} />}
              </div>
            </div>
          </div>
        </div>

        {/* 1. solution.yaml */}
        <SectionCard title="solution.yaml" icon={FileText} color="text-purple-400">
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-[hsl(var(--muted))] p-3 font-mono text-xs leading-5 text-[hsl(var(--foreground))]">
            {solutionYamlContent}
          </pre>
        </SectionCard>

        {/* 2. 角色定义 — 点击展开每个角色的 AGENTS.md.j2 */}
        <SectionCard title={`角色定义 (${roles.length})`} icon={Users} color="text-blue-400">
          <div className="space-y-2">
            {roles.map((role) => {
              const roleAgents = rolesData?.find((r) => r.role === role)
              const isExpanded = expandedRoles.has(role)
              return (
                <div key={role} className="rounded-lg border border-blue-500/20 bg-blue-500/5">
                  <button
                    type="button"
                    onClick={() => toggleRole(role)}
                    className="flex w-full items-center gap-3 px-3 py-2.5 text-left"
                  >
                    <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-blue-500/15 text-blue-400">
                      <Users size={13} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <span className="text-sm font-medium text-[hsl(var(--foreground))]">{role}</span>
                      {roleAgents?.content ? (
                        <span className="ml-2 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-400">
                          已配置提示词
                        </span>
                      ) : (
                        <span className="ml-2 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-400">
                          未配置提示词
                        </span>
                      )}
                    </div>
                    <ChevronDown
                      size={14}
                      className={`shrink-0 text-[hsl(var(--muted-foreground))] transition-transform ${isExpanded ? "rotate-180" : ""}`}
                    />
                  </button>
                  {isExpanded && (
                    <div className="border-t border-blue-500/10 px-3 pb-3 pt-2">
                      {roleAgents?.content ? (
                        <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-lg bg-[hsl(var(--muted))] p-3 font-mono text-xs leading-5 text-[hsl(var(--foreground))]">
                          {roleAgents.content}
                        </pre>
                      ) : (
                        <p className="text-xs text-[hsl(var(--muted-foreground))]">
                          该角色暂无 AGENTS.md 提示词配置
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </SectionCard>

        {/* 3. 技能概览 — 列出本 Solution 提供的所有 skill（含 name + description） */}
        <SectionCard
          title={`技能概览 (${skillsOverview?.length ?? 0})`}
          icon={Wrench}
          color="text-amber-400"
        >
          {skillsOverview && skillsOverview.length > 0 ? (
            <div className="space-y-1.5">
              {skillsOverview.map((s) => (
                <div
                  key={s.id}
                  className="flex items-start gap-2 rounded-md border border-amber-500/15 bg-amber-500/5 px-2.5 py-2"
                >
                  <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-amber-500/15 text-amber-400">
                    <Wrench size={11} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-medium text-[hsl(var(--foreground))]">
                        {s.name}
                      </span>
                      {s.source === "imported" && (
                        <span className="shrink-0 rounded border border-violet-500/30 bg-violet-500/10 px-1 py-px text-[9px] font-medium text-violet-300">
                          BladeHub 导入
                        </span>
                      )}
                      {s.error && (
                        <span className="shrink-0 rounded border border-amber-500/40 bg-amber-500/10 px-1 py-px text-[9px] font-medium text-amber-500">
                          缺 SKILL.md frontmatter
                        </span>
                      )}
                    </div>
                    {s.description ? (
                      <p className="mt-0.5 line-clamp-2 text-[11px] leading-relaxed text-[hsl(var(--muted-foreground))]">
                        {s.description}
                      </p>
                    ) : (
                      <p className="mt-0.5 text-[11px] italic text-[hsl(var(--muted-foreground))]/60">
                        暂无 description
                      </p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-[hsl(var(--muted-foreground))]">
              当前 Solution 没有内置 skill（写到 <code className="text-amber-400">solution_name/skills/&lt;id&gt;/SKILL.md</code> 后会自动出现）
            </p>
          )}
        </SectionCard>

        {/* 4. 目录结构 */}
        <SectionCard title="目录结构" icon={FolderTree} color="text-emerald-400">
          <div className="rounded-lg bg-[hsl(var(--muted))] p-3 font-mono text-xs leading-6">
            {solutionTree.isLoading ? (
              <div className="flex items-center gap-2 text-[hsl(var(--muted-foreground))]">
                <Loader2 className="animate-spin" size={12} />
                加载目录结构…
              </div>
            ) : solutionTree.isEmpty ? (
              <p className="text-[hsl(var(--muted-foreground))]">solution_name 目录为空</p>
            ) : (
              <TreeNodeView node={solutionTree.node} />
            )}
          </div>
        </SectionCard>
      </div>
    </div>
  )
}
