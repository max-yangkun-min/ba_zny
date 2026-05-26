import {
  type MulticaRuntime,
  type ProdAgentCatalogSolution,
  type ProdAgentRecord,
  prodSolutionApi,
  skillsApi,
} from "@blade-hq/agent-kit/react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { useLocation, useRoute } from "wouter"
import { StudioSharedSidebar } from "../StudioSharedSidebar"

const DEFAULT_AGENT_TEMPLATE = `你是智能体

当前会话：{{ session.id }}

## 核心工作流

## 注意事项`

type SkillInputMode = "external" | "raw"

function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

function normalizeSkillList(items: string[]): string[] {
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const skill = item.trim()
    if (!skill || seen.has(skill)) continue
    seen.add(skill)
    normalized.push(skill)
  }
  return normalized
}

function normalizeSkillSearchResults(
  items: Array<{ skill_id?: string; display_name?: string }>,
): Array<{ skillId: string; displayName: string }> {
  const normalized: Array<{ skillId: string; displayName: string }> = []
  const seen = new Set<string>()
  for (const item of items) {
    const skillId = (item.skill_id ?? "").trim()
    if (!skillId || seen.has(skillId)) continue
    seen.add(skillId)
    normalized.push({
      skillId,
      displayName: (item.display_name ?? "").trim(),
    })
  }
  return normalized
}

export function ProdAgentPage() {
  const [matched, params] = useRoute("/studio/prod_agents/:agentId")
  const routeAgentId = matched ? params?.agentId ?? "bladeai" : "bladeai"
  const [, setLocation] = useLocation()

  const queryClient = useQueryClient()
  const [name, setName] = useState("代码审查助手")
  const [runtimeProvider, setRuntimeProvider] = useState("bladeai")
  const [solutionId, setSolutionId] = useState("")
  const [bizRoleId, setBizRoleId] = useState("")
  const [agentTemplate, setAgentTemplate] = useState(DEFAULT_AGENT_TEMPLATE)
  const [initialMode, setInitialMode] = useState("executing")
  const [skillInputMode, setSkillInputMode] = useState<SkillInputMode>("external")
  const [selectedSkills, setSelectedSkills] = useState<string[]>([])
  const [skillQuery, setSkillQuery] = useState("")
  const [skillSearchLoading, setSkillSearchLoading] = useState(false)
  const [skillOptions, setSkillOptions] = useState<Array<{ skillId: string; displayName: string }>>([])
  const [rawSkillRows, setRawSkillRows] = useState<Array<{ name: string; content: string }>>([{ name: "", content: "" }])
  const [editingRawSkillIndex, setEditingRawSkillIndex] = useState<number | null>(null)
  const [initScript, setInitScript] = useState("")
  const [layoutType, setLayoutType] = useState("default")
  const [previewRows, setPreviewRows] = useState<Array<{ name: string; url: string }>>([{ name: "", url: "" }])
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [includeArchived, setIncludeArchived] = useState(false)
  const basicSectionRef = useRef<HTMLDivElement | null>(null)
  const templateSectionRef = useRef<HTMLDivElement | null>(null)
  const initScriptSectionRef = useRef<HTMLDivElement | null>(null)
  const skillsSectionRef = useRef<HTMLDivElement | null>(null)
  const previewSectionRef = useRef<HTMLDivElement | null>(null)

  const catalogQuery = useQuery({
    queryKey: ["prod-agents", "catalog", "solutions"],
    queryFn: () => prodSolutionApi.listProdAgentCatalogSolutions(),
  })
  const runtimeQuery = useQuery({
    queryKey: ["prod-agents", "runtimes"],
    queryFn: () => prodSolutionApi.listAgentRuntimes(),
  })
  const agentListQuery = useQuery({
    queryKey: ["prod-agents", "list", includeArchived],
    queryFn: () => prodSolutionApi.listProdAgents(),
  })
  const agentDetailQuery = useQuery({
    enabled: routeAgentId.trim().length > 0,
    queryKey: ["prod-agents", "detail", routeAgentId],
    queryFn: () => prodSolutionApi.getProdAgent(routeAgentId),
  })

  const runtimeProviderOptions = useMemo(() => {
    const items = runtimeQuery.data ?? []
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of items) {
      const provider = String(item.provider ?? item.provider_name ?? item.name ?? "").trim().toLowerCase()
      if (!provider || seen.has(provider)) continue
      seen.add(provider)
      out.push(provider)
    }
    return out
  }, [runtimeQuery.data])

  const selectedRuntime = useMemo<MulticaRuntime | null>(() => {
    const items = runtimeQuery.data ?? []
    const target = runtimeProvider.trim().toLowerCase()
    if (!target) return null
    return (
      items.find((item) => {
        const candidates = [item.provider, item.provider_name, item.name]
        return candidates.some(
          (val) => typeof val === "string" && val.trim().toLowerCase().includes(target),
        )
      }) ?? null
    )
  }, [runtimeQuery.data, runtimeProvider])
  const bladeaiRuntimeIdSet = useMemo(
    () => new Set((runtimeQuery.data ?? [])
      .filter((item) => {
        const candidates = [item.provider, item.provider_name, item.name]
        return candidates.some(
          (val) => typeof val === "string" && val.trim().toLowerCase().includes("bladeai"),
        )
      })
      .map((item) => item.id)),
    [runtimeQuery.data],
  )
  const bladeaiAgents = useMemo<ProdAgentRecord[]>(() => {
    const all = agentListQuery.data ?? []
    return all.filter((item) => {
      const runtime = item.runtime_id ?? ""
      return bladeaiRuntimeIdSet.has(runtime)
    })
  }, [agentListQuery.data, bladeaiRuntimeIdSet])

  const selectedSolution = useMemo<ProdAgentCatalogSolution | null>(() => {
    const all = catalogQuery.data ?? []
    return all.find((item) => item.id === solutionId) ?? null
  }, [catalogQuery.data, solutionId])

  useEffect(() => {
    if (!solutionId && catalogQuery.data && catalogQuery.data.length > 0) {
      const first = catalogQuery.data[0]
      setSolutionId(first.id)
      setLayoutType("default")
      setInitialMode(first.initial_mode || "executing")
      setBizRoleId(first.roles[0]?.id ?? "default")
    }
  }, [solutionId, catalogQuery.data])

  useEffect(() => {
    if (!selectedSolution) return
    if (!selectedSolution.roles.some((role) => role.id === bizRoleId)) {
      setBizRoleId(selectedSolution.roles[0]?.id ?? "default")
    }
  }, [selectedSolution, bizRoleId])

  useEffect(() => {
    const query = skillQuery.trim()
    if (!query) {
      setSkillOptions([])
      setSkillSearchLoading(false)
      return
    }
    let cancelled = false
    setSkillSearchLoading(true)
    const timer = window.setTimeout(async () => {
      try {
        const results = await skillsApi.searchSkills(query, 8)
        if (cancelled) return
        const normalized = normalizeSkillSearchResults(results).filter(
          (item) => !selectedSkills.includes(item.skillId),
        )
        setSkillOptions(normalized)
      } catch {
        if (!cancelled) setSkillOptions([])
      } finally {
        if (!cancelled) setSkillSearchLoading(false)
      }
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [skillQuery, selectedSkills])

  function addSkill(skillId: string) {
    const normalized = skillId.trim()
    if (!normalized) return
    setSelectedSkills((prev) => normalizeSkillList([...prev, normalized]))
    setSkillQuery("")
    setSkillOptions([])
  }

  function removeSkill(skillId: string) {
    setSelectedSkills((prev) => prev.filter((item) => item !== skillId))
  }

  function addRawSkillRow() {
    setRawSkillRows((prev) => [...prev, { name: "", content: "" }])
    setEditingRawSkillIndex(rawSkillRows.length)
  }

  function removeRawSkillRow(index: number) {
    setRawSkillRows((prev) => {
      const next = prev.filter((_, i) => i !== index)
      if (next.length === 0) return [{ name: "", content: "" }]
      return next
    })
    setEditingRawSkillIndex((current) => {
      if (current === null) return null
      if (current === index) return null
      return current > index ? current - 1 : current
    })
  }

  function setRawSkillField(index: number, field: "name" | "content", value: string) {
    setRawSkillRows((prev) => prev.map((row, i) => (i === index ? { ...row, [field]: value } : row)))
  }

  function addPreviewRow() {
    setPreviewRows((prev) => [...prev, { name: "", url: "" }])
  }

  function removePreviewRow(index: number) {
    setPreviewRows((prev) => {
      if (prev.length === 1) return [{ name: "", url: "" }]
      return prev.filter((_, i) => i !== index)
    })
  }

  function setPreviewField(index: number, field: "name" | "url", value: string) {
    setPreviewRows((prev) => prev.map((row, i) => (i === index ? { ...row, [field]: value } : row)))
  }

  const createMutation = useMutation({
    mutationFn: () => {
      if (!selectedRuntime?.id) {
        throw new Error(`未找到 runtime_provider=${runtimeProvider} 对应的 runtime_id`)
      }
      const normalizedRawRows = rawSkillRows
        .map((row) => ({ name: row.name.trim(), content: row.content }))
        .filter((row) => row.name)
      const skills = skillInputMode === "external"
        ? selectedSkills
        : normalizedRawRows.map((row) => row.name)
      const skillsDataRaw: Record<string, string> = skillInputMode === "external"
        ? {}
        : Object.fromEntries(normalizedRawRows.map((row) => [row.name, row.content]))
      const previewUrls = previewRows
        .map((row) => ({ name: row.name.trim(), url: row.url.trim() }))
        .filter((row) => row.name && row.url)
      return prodSolutionApi.createProdAgent({
        name: name.trim(),
        agent_id: null,
        solution_id: solutionId,
        biz_role_id: bizRoleId || "default",
        agent_template: agentTemplate,
        initial_mode: initialMode || null,
        skills,
        skills_data: skillsDataRaw,
        init_script: initScript,
        layout_type: layoutType || "default",
        preview_urls: previewUrls,
        runtime_id: selectedRuntime.id,
        visibility: "workspace",
        instructions: "",
      })
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ["prod-agents", "list"] })
      setShowCreateDialog(false)
      setLocation("/studio/prod_agents/bladeai")
    },
  })

  function scrollToSection(target: "basic" | "template" | "init_script" | "skills" | "preview") {
    const map = {
      basic: basicSectionRef.current,
      template: templateSectionRef.current,
      init_script: initScriptSectionRef.current,
      skills: skillsSectionRef.current,
      preview: previewSectionRef.current,
    }
    map[target]?.scrollIntoView({ behavior: "smooth", block: "start" })
  }

  return (
    <div className="studio flex h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <StudioSharedSidebar
        activeKey="agent"
        onGoSolution={() => setLocation("/studio/prod_solution/")}
        onGoAgent={() => setLocation("/studio/prod_agents/bladeai")}
      />
      <section className="flex-1 overflow-hidden p-5 shadow-xl">
        <div className="h-full grid grid-cols-1 gap-4 lg:grid-cols-[minmax(220px,280px)_minmax(600px,1fr)]">
          <div className="min-h-0 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
            <div className="mb-3 flex items-center justify-between">
              <div className="text-sm font-medium">智能体列表</div>
              <button
                type="button"
                className="rounded bg-[hsl(var(--primary))] px-3 py-1.5 text-xs text-[hsl(var(--primary-foreground))]"
                onClick={() => setShowCreateDialog(true)}
              >
                创建智能体
              </button>
            </div>
            <label className="mb-2 flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
              <input type="checkbox" checked={includeArchived} onChange={(e) => setIncludeArchived(e.target.checked)} />
              包含归档
            </label>
            {agentListQuery.isLoading ? (
              <div className="text-xs text-[hsl(var(--muted-foreground))]">加载中...</div>
            ) : agentListQuery.isError ? (
              <div className="text-xs text-red-500">{agentListQuery.error.message}</div>
            ) : bladeaiAgents.length === 0 ? (
              <div className="text-xs text-[hsl(var(--muted-foreground))]">暂无 bladeai 运行时智能体</div>
            ) : (
              <div className="max-h-full overflow-y-auto space-y-2 pr-1">
                {bladeaiAgents.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`w-full rounded border px-2 py-2 text-left text-xs hover:bg-[hsl(var(--muted)/0.4)] ${
                      routeAgentId === "bladeai" ? "border-[hsl(var(--primary))]" : ""
                    }`}
                    onClick={() => setLocation("/studio/prod_agents/bladeai")}
                  >
                    <div className="font-medium">{item.name}</div>
                    <div className="truncate text-[hsl(var(--muted-foreground))]">{item.id}</div>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="min-h-0 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
            <div className="mb-2 text-sm font-medium">智能体详情</div>
            {agentDetailQuery.isLoading ? (
              <div className="text-xs text-[hsl(var(--muted-foreground))]">加载中...</div>
            ) : agentDetailQuery.isError ? (
              <div className="text-xs text-red-500">{agentDetailQuery.error.message}</div>
            ) : agentDetailQuery.data ? (
              <pre className="max-h-full overflow-auto rounded bg-[hsl(var(--muted)/0.35)] p-3 text-xs">
                {prettyJson(agentDetailQuery.data)}
              </pre>
            ) : (
              <div className="text-xs text-[hsl(var(--muted-foreground))]">请选择一个智能体查看详情。</div>
            )}
          </div>
        </div>
      </section>

      {showCreateDialog ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4">
          <div className="w-full max-w-6xl rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5 shadow-xl">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-medium">创建智能体（初版）</h2>
              <button
                type="button"
                className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                onClick={() => setShowCreateDialog(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-[220px_minmax(0,1fr)]">
              <aside className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-3">
                <div className="space-y-0 text-sm">
                  <button type="button" className="block w-full py-2 text-left hover:text-[hsl(var(--primary))]" onClick={() => scrollToSection("basic")}>基本</button>
                  <div className="border-t border-[hsl(var(--border))]" />
                  <button type="button" className="block w-full py-2 text-left hover:text-[hsl(var(--primary))]" onClick={() => scrollToSection("template")}>agent_template</button>
                  <div className="border-t border-[hsl(var(--border))]" />
                  <button type="button" className="block w-full py-2 text-left hover:text-[hsl(var(--primary))]" onClick={() => scrollToSection("skills")}>skills</button>
                  <div className="border-t border-[hsl(var(--border))]" />
                  <button type="button" className="block w-full py-2 text-left hover:text-[hsl(var(--primary))]" onClick={() => scrollToSection("init_script")}>init_script</button>
                  <div className="border-t border-[hsl(var(--border))]" />
                  <button type="button" className="block w-full py-2 text-left hover:text-[hsl(var(--primary))]" onClick={() => scrollToSection("preview")}>额外预览地址</button>
                </div>
                <div className="mt-6 space-y-2">
                  <button type="button" className="w-full rounded-md border border-[hsl(var(--border))] px-3 py-2 text-sm" onClick={() => setShowCreateDialog(false)}>取消</button>
                  <button
                    type="button"
                    className="w-full rounded-md bg-[hsl(var(--primary))] px-3 py-2 text-sm text-[hsl(var(--primary-foreground))] disabled:opacity-50"
                    disabled={createMutation.isPending || !name.trim() || !solutionId.trim() || !selectedRuntime?.id}
                    onClick={() => createMutation.mutate()}
                  >
                    {createMutation.isPending ? "创建中..." : "确认创建"}
                  </button>
                </div>
              </aside>

              <div className="max-h-[72vh] overflow-y-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-3">
                <div ref={basicSectionRef} className="grid scroll-mt-2 grid-cols-1 gap-3 lg:grid-cols-3">
                  <div className="lg:col-span-3 text-sm font-medium">基本</div>
                  <div>
                    <span className="mb-1 block text-xs text-[hsl(var(--muted-foreground))]">名称</span>
                    <input className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]" value={name} onChange={(e) => setName(e.target.value)} />
                  </div>
                  <div>
                    <span className="mb-1 block text-xs text-[hsl(var(--muted-foreground))]">Solution</span>
                    <select className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]" value={solutionId} onChange={(e) => {
                      const next = e.target.value
                      setSolutionId(next)
                      const found = (catalogQuery.data ?? []).find((item) => item.id === next)
                      if (found) {
                        setLayoutType("default")
                        setInitialMode(found.initial_mode || "executing")
                        setBizRoleId(found.roles[0]?.id ?? "default")
                      }
                    }}>
                      {(catalogQuery.data ?? []).map((item) => (
                        <option key={item.id} value={item.id}>{item.name} ({item.id})</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <span className="mb-1 block text-xs text-[hsl(var(--muted-foreground))]">BizRole</span>
                    <select className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]" value={bizRoleId} onChange={(e) => setBizRoleId(e.target.value)}>
                      {(selectedSolution?.roles ?? []).map((role) => (
                        <option key={role.id} value={role.id}>{role.name} ({role.id})</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <span className="mb-1 block text-xs text-[hsl(var(--muted-foreground))]">runtime_provider</span>
                    <select className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]" value={runtimeProvider} onChange={(e) => setRuntimeProvider(e.target.value)}>
                      {runtimeProviderOptions.length > 0 ? (
                        runtimeProviderOptions.map((provider) => (
                          <option key={provider} value={provider}>{provider}</option>
                        ))
                      ) : (
                        <option value="bladeai">bladeai</option>
                      )}
                    </select>
                    <div className="mt-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                      解析得到 runtime_id：{selectedRuntime?.id ?? "未匹配"}
                    </div>
                  </div>
                  <div>
                    <span className="mb-1 block text-xs text-[hsl(var(--muted-foreground))]">initial_mode</span>
                    <select
                      className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                      value={initialMode}
                      onChange={(e) => setInitialMode(e.target.value)}
                    >
                      <option value="executing">executing</option>
                    </select>
                  </div>
                  <div>
                    <span className="mb-1 block text-xs text-[hsl(var(--muted-foreground))]">layout_type</span>
                    <select
                      className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                      value={layoutType}
                      onChange={(e) => setLayoutType(e.target.value)}
                    >
                      <option value="default">default</option>
                    </select>
                  </div>
                </div>

                <div ref={templateSectionRef} className="mt-4 scroll-mt-2 space-y-2">
                  <div className="text-sm font-medium">agent_template</div>
                  <div>
                    <span className="mb-1 block text-xs text-[hsl(var(--muted-foreground))]">agent_template (agent.md.j2)</span>
                    <textarea className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm font-mono outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]" rows={6} value={agentTemplate} onChange={(e) => setAgentTemplate(e.target.value)} />
                  </div>
                </div>

                <div ref={skillsSectionRef} className="mt-4 scroll-mt-2">
                  <div className="mb-2 text-sm font-medium">skills</div>
                  <div className="mb-2 flex gap-2">
                    <button
                      type="button"
                      className={`rounded-md px-2.5 py-1 text-xs ${
                        skillInputMode === "external"
                          ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                          : "border border-[hsl(var(--border))]"
                      }`}
                      onClick={() => setSkillInputMode("external")}
                    >
                      外部引用
                    </button>
                    <button
                      type="button"
                      className={`rounded-md px-2.5 py-1 text-xs ${
                        skillInputMode === "raw"
                          ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                          : "border border-[hsl(var(--border))]"
                      }`}
                      onClick={() => setSkillInputMode("raw")}
                    >
                      原文
                    </button>
                  </div>
                  {skillInputMode === "external" ? (
                    <>
                      <input
                        className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                        placeholder="搜索 skill（例如 sf_module）"
                        value={skillQuery}
                        onChange={(e) => setSkillQuery(e.target.value)}
                        onKeyDown={(event) => {
                          if (event.key !== "Enter") return
                          event.preventDefault()
                          if (skillOptions.length > 0) {
                            addSkill(skillOptions[0]?.skillId ?? "")
                            return
                          }
                          addSkill(skillQuery)
                        }}
                      />
                      <div className="relative">
                        {(skillSearchLoading || skillOptions.length > 0) && (
                          <div className="absolute left-0 right-0 top-1 z-20 max-h-40 overflow-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-lg">
                            {skillSearchLoading && (
                              <p className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">搜索中...</p>
                            )}
                            {!skillSearchLoading &&
                              skillOptions.map((item) => (
                                <button
                                  key={item.skillId}
                                  type="button"
                                  className="flex w-full items-center justify-between px-3 py-2 text-left text-sm text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"
                                  onClick={() => addSkill(item.skillId)}
                                >
                                  <span className="truncate">{item.skillId}</span>
                                  {item.displayName ? (
                                    <span className="ml-2 truncate text-xs text-[hsl(var(--muted-foreground))]">
                                      {item.displayName}
                                    </span>
                                  ) : null}
                                </button>
                              ))}
                          </div>
                        )}
                      </div>
                      <div className="mt-2 flex min-h-10 flex-wrap gap-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2">
                        {selectedSkills.length === 0 ? (
                          <span className="text-xs text-[hsl(var(--muted-foreground))]">暂无已选技能</span>
                        ) : (
                          selectedSkills.map((skillId) => (
                            <span
                              key={skillId}
                              className="inline-flex items-center gap-1 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--accent))] px-2 py-1 text-xs text-[hsl(var(--foreground))]"
                            >
                              <span>{skillId}</span>
                              <button
                                type="button"
                                className="rounded-full p-0.5 hover:bg-[hsl(var(--background))]"
                                onClick={() => removeSkill(skillId)}
                                aria-label={`移除 ${skillId}`}
                              >
                                <X size={12} aria-hidden="true" />
                              </button>
                            </span>
                          ))
                        )}
                        </div>
                    </>
                  ) : (
                    <div className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2 space-y-2">
                      <div className="flex justify-end">
                        <button
                          type="button"
                          className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-1 text-xs"
                          onClick={addRawSkillRow}
                        >
                          添加 Skill
                        </button>
                      </div>
                      {rawSkillRows.map((row, index) => {
                        const expanded = editingRawSkillIndex === index
                        return (
                          <div key={`${index}-raw-skill`} className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-2">
                            <button
                              type="button"
                              className="w-full text-left"
                              onClick={() => setEditingRawSkillIndex(expanded ? null : index)}
                            >
                              <div className="text-sm font-medium">{row.name.trim() || `skill-${index + 1}`}</div>
                              <div className="mt-1 truncate text-xs text-[hsl(var(--muted-foreground))]">
                                {row.content.trim() || "（空内容）"}
                              </div>
                            </button>
                            {expanded ? (
                              <div className="mt-2 space-y-2">
                                <input
                                  className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                                  placeholder="skill name"
                                  value={row.name}
                                  onChange={(e) => setRawSkillField(index, "name", e.target.value)}
                                />
                                <textarea
                                  className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm font-mono outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                                  rows={4}
                                  placeholder="skill content"
                                  value={row.content}
                                  onChange={(e) => setRawSkillField(index, "content", e.target.value)}
                                />
                                <div className="flex justify-end">
                                  <button
                                    type="button"
                                    className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1 text-xs"
                                    onClick={() => removeRawSkillRow(index)}
                                  >
                                    删除
                                  </button>
                                </div>
                              </div>
                            ) : null}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                <div ref={initScriptSectionRef} className="mt-4 scroll-mt-2 space-y-2">
                  <div className="text-sm font-medium">init_script</div>
                  <div>
                    <span className="mb-1 block text-xs text-[hsl(var(--muted-foreground))]">init_script</span>
                    <textarea className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm font-mono outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]" rows={4} value={initScript} onChange={(e) => setInitScript(e.target.value)} />
                  </div>
                </div>

                <div ref={previewSectionRef} className="mt-4 scroll-mt-2">
                  <div className="mb-2 text-sm font-medium">额外预览地址</div>
                  <div className="mb-1 flex items-center justify-between">
                    <span className="text-xs text-[hsl(var(--muted-foreground))]">预览地址</span>
                    <button
                      type="button"
                      className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2.5 py-1.5 text-xs"
                      onClick={addPreviewRow}
                    >
                      新增地址
                    </button>
                  </div>
                  <div className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2 space-y-2">
                    {previewRows.map((row, index) => (
                      <div
                        key={`${index}-preview-row`}
                        className="grid grid-cols-1 gap-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-2 lg:grid-cols-[1fr_2fr_auto]"
                      >
                        <input
                          className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                          placeholder="名称"
                          value={row.name}
                          onChange={(e) => setPreviewField(index, "name", e.target.value)}
                        />
                        <input
                          className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                          placeholder="https://..."
                          value={row.url}
                          onChange={(e) => setPreviewField(index, "url", e.target.value)}
                        />
                        <button
                          type="button"
                          className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1 text-xs"
                          onClick={() => removePreviewRow(index)}
                        >
                          删除
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
                {createMutation.isError ? (
                  <div className="mt-3 text-xs text-red-500">{createMutation.error.message}</div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
