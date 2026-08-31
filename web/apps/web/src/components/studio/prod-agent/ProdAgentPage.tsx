import {
  type MulticaRuntime,
  type ProdAgentRecord,
  prodSolutionApi,
  skillsApi,
} from "@/agent"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  BookOpen,
  Bot,
  Briefcase,
  Bug,
  ChevronDown,
  Code2,
  Cpu,
  Database,
  FlaskConical,
  Globe,
  GraduationCap,
  Hammer,
  Lightbulb,
  Megaphone,
  Palette,
  Plane,
  Play,
  RefreshCw,
  Shield,
  ShieldCheck,
  Sparkles,
  Stethoscope,
  Trash2,
  type LucideIcon,
  Wrench,
  X,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { useLocation, useRoute } from "wouter"
import { StudioSharedSidebar } from "../StudioSharedSidebar"
import { SkillsPage } from "../skills/SkillsPage"
import { ProdAgentDesignPage } from "./ProdAgentDesignPage"
import { STUDIO_LAYOUT_TYPES, getSupportedStudioLayoutType } from "./layout-types"

const DEFAULT_AGENT_TEMPLATE = `你是智能体

当前会话：{{ session.id }}

## 核心工作流

## 注意事项`

type SkillInputMode = "external" | "raw"
type CustomIconOption = { value: string; label: string; icon: LucideIcon }
type AgentDetailTab = "info" | "definition" | "run"

const CUSTOM_ICON_OPTIONS: CustomIconOption[] = [
  { value: "sparkles", label: "通用", icon: Sparkles },
  { value: "briefcase", label: "办公", icon: Briefcase },
  { value: "shield-check", label: "合规", icon: ShieldCheck },
  { value: "shield", label: "安全", icon: Shield },
  { value: "database", label: "数据", icon: Database },
  { value: "code-2", label: "开发", icon: Code2 },
  { value: "cpu", label: "AI", icon: Cpu },
  { value: "bot", label: "助手", icon: Bot },
  { value: "bug", label: "排障", icon: Bug },
  { value: "flask-conical", label: "实验", icon: FlaskConical },
  { value: "stethoscope", label: "诊断", icon: Stethoscope },
  { value: "globe", label: "信息", icon: Globe },
  { value: "megaphone", label: "运营", icon: Megaphone },
  { value: "graduation-cap", label: "学习", icon: GraduationCap },
  { value: "book-open", label: "文档", icon: BookOpen },
  { value: "lightbulb", label: "创意", icon: Lightbulb },
  { value: "palette", label: "设计", icon: Palette },
  { value: "plane", label: "出行", icon: Plane },
  { value: "hammer", label: "工程", icon: Hammer },
  { value: "wrench", label: "运维", icon: Wrench },
]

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
  const routeAgentId = matched ? params?.agentId ?? "" : ""
  const isVirtualPanelRoute =
    routeAgentId === "skills" || routeAgentId === "design" || routeAgentId === "users" || routeAgentId === "workspaces"
  const [, setLocation] = useLocation()

  const queryClient = useQueryClient()
  const [name, setName] = useState("")
  const [icon, setIcon] = useState("")
  const [iconMenuOpen, setIconMenuOpen] = useState(false)
  const [runtimeProvider, setRuntimeProvider] = useState("bladeai")
  const [solutionId, setSolutionId] = useState("")
  const [bizRoleId, setBizRoleId] = useState("default")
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
  const [editingRecordId, setEditingRecordId] = useState<string | null>(null)
  const [activePanel, setActivePanel] = useState<"agent" | "user" | "work" | "skill" | "design">("agent")
  const [activeDetailTab, setActiveDetailTab] = useState<AgentDetailTab>("info")
  const [showSolutionOptions, setShowSolutionOptions] = useState(false)
  const basicSectionRef = useRef<HTMLDivElement | null>(null)
  const templateSectionRef = useRef<HTMLDivElement | null>(null)
  const initScriptSectionRef = useRef<HTMLDivElement | null>(null)
  const skillsSectionRef = useRef<HTMLDivElement | null>(null)
  const previewSectionRef = useRef<HTMLDivElement | null>(null)
  const iconMenuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    function onPointerDown(event: MouseEvent) {
      if (!iconMenuRef.current) return
      if (!iconMenuRef.current.contains(event.target as Node)) {
        setIconMenuOpen(false)
      }
    }
    document.addEventListener("mousedown", onPointerDown)
    return () => document.removeEventListener("mousedown", onPointerDown)
  }, [])

  const catalogQuery = useQuery({
    queryKey: ["prod-agents", "catalog", "solutions"],
    queryFn: () => prodSolutionApi.listProdAgentCatalogSolutions(),
  })
  const runtimeQuery = useQuery({
    queryKey: ["prod-agents", "runtimes"],
    queryFn: () => prodSolutionApi.listAgentRuntimes(),
  })
  const agentListQuery = useQuery({
    queryKey: ["prod-agents", "list"],
    queryFn: () => prodSolutionApi.listProdAgents(),
  })
  const agentDetailQuery = useQuery({
    enabled: routeAgentId.trim().length > 0 && !isVirtualPanelRoute,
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
  const solutionOptions = useMemo(() => catalogQuery.data ?? [], [catalogQuery.data])
  const bladeaiAgents = useMemo<ProdAgentRecord[]>(() => {
    const all = agentListQuery.data ?? []
    return all.filter((item) => (item.runtime_provider ?? "").toLowerCase().includes("bladeai"))
  }, [agentListQuery.data])
  const selectedAgent = useMemo(
    () => agentDetailQuery.data ?? bladeaiAgents.find((item) => item.id === routeAgentId) ?? null,
    [agentDetailQuery.data, bladeaiAgents, routeAgentId],
  )
  const detailTabs = useMemo<Array<[AgentDetailTab, string]>>(
    () =>
      isGeneralAssistant(selectedAgent)
        ? [
            ["info", "信息"],
            ["run", "运行"],
          ]
        : [
            ["info", "信息"],
            ["definition", "定义"],
            ["run", "运行"],
          ],
    [selectedAgent],
  )
  useEffect(() => {
    if (selectedAgent && isGeneralAssistant(selectedAgent) && activeDetailTab === "definition") {
      setActiveDetailTab("info")
    }
  }, [activeDetailTab, selectedAgent])
  useEffect(() => {
    if (routeAgentId === "skills") {
      setActivePanel("skill")
      return
    }
    if (routeAgentId === "users") {
      setActivePanel("user")
      return
    }
    if (routeAgentId === "workspaces") {
      setActivePanel("work")
      return
    }
    if (routeAgentId === "design") {
      setActivePanel("design")
      return
    }
    setActivePanel("agent")
  }, [routeAgentId])

  const workspaceReferenceQuery = useQuery({
    enabled: Boolean(selectedAgent),
    queryKey: ["prod-agents", "workspace-references", selectedAgent?.id],
    queryFn: () =>
      selectedAgent
        ? prodSolutionApi.getProdAgentWorkspaceReferences(selectedAgent.id)
        : Promise.resolve({ items: [], count: 0 }),
  })
  const refreshWorkspaceReferenceMutation = useMutation({
    mutationFn: () =>
      selectedAgent
        ? prodSolutionApi.getProdAgentWorkspaceReferences(selectedAgent.id, { refresh: true })
        : Promise.resolve({ items: [], count: 0 }),
    onSuccess: (payload) => {
      if (!selectedAgent) return
      queryClient.setQueryData(["prod-agents", "workspace-references", selectedAgent.id], payload)
    },
  })

  const isEditMode = editingRecordId !== null

  function openEditDialog(record: ProdAgentRecord) {
    setName(record.name)
    setIcon(record.icon || "")
    setSolutionId(record.solution_id)
    setBizRoleId(record.biz_role_id)
    setRuntimeProvider(record.runtime_provider || "bladeai")
    setInitialMode(record.initial_mode || "executing")
    setLayoutType(getSupportedStudioLayoutType(record.layout_type))
    setAgentTemplate(record.agent_template || DEFAULT_AGENT_TEMPLATE)
    setInitScript(record.init_script || "")
    setPreviewRows(
      record.preview_urls.length > 0
        ? record.preview_urls.map((item) => ({ name: item.name, url: item.url }))
        : [{ name: "", url: "" }],
    )
    if (record.skills_data_raw && Object.keys(record.skills_data_raw).length > 0) {
      setSkillInputMode("raw")
      setRawSkillRows(
        Object.entries(record.skills_data_raw).map(([k, v]) => ({ name: k, content: v })),
      )
      setEditingRawSkillIndex(null)
    } else {
      setSkillInputMode("external")
      setSelectedSkills(record.skills ?? [])
      setRawSkillRows([{ name: "", content: "" }])
      setEditingRawSkillIndex(null)
    }
    setEditingRecordId(record.id)
    setShowCreateDialog(true)
  }

  function handleSolutionChange(next: string) {
    setSolutionId(next)
    const found = (catalogQuery.data ?? []).find((item) => item.id === next)
    if (found) {
      setLayoutType(getSupportedStudioLayoutType(found.layout_type))
      setInitialMode(found.initial_mode || "executing")
      return
    }
  }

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
        icon: icon.trim(),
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
        runtime_provider: runtimeProvider.trim().toLowerCase(),
        visibility: "public",
        instructions: "",
      })
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ["prod-agents", "list"] })
      if (created.create_warning) {
        window.alert(created.create_warning)
      }
      setShowCreateDialog(false)
      setLocation("/studio/prod_agents")
    },
  })
  const startSessionMutation = useMutation({
    mutationFn: (recordId: string) => prodSolutionApi.startProdAgentSession(recordId),
    onSuccess: (result) => {
      const target = `/sol/${encodeURIComponent(result.route_solution_id)}/sess/${encodeURIComponent(result.session_id)}`
      window.open(target, "_blank")
    },
  })
  const deleteMutation = useMutation({
    mutationFn: (recordId: string) => prodSolutionApi.deleteProdAgent(recordId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["prod-agents", "list"] })
      if (routeAgentId) {
        setLocation("/studio/prod_agents")
      }
    },
  })
  const updateMutation = useMutation({
    mutationFn: (recordId: string) => {
      const normalizedRawRows = rawSkillRows
        .map((row) => ({ name: row.name.trim(), content: row.content }))
        .filter((row) => row.name)
      const skills = skillInputMode === "external" ? selectedSkills : normalizedRawRows.map((row) => row.name)
      const skillsDataRaw: Record<string, string> = skillInputMode === "external"
        ? {}
        : Object.fromEntries(normalizedRawRows.map((row) => [row.name, row.content]))
      const previewUrls = previewRows
        .map((row) => ({ name: row.name.trim(), url: row.url.trim() }))
        .filter((row) => row.name && row.url)
      return prodSolutionApi.updateProdAgent(recordId, {
        name: name.trim(),
        icon: icon.trim(),
        solution_id: solutionId.trim(),
        biz_role_id: bizRoleId.trim() || "default",
        agent_template: agentTemplate,
        initial_mode: initialMode || null,
        skills,
        skills_data: skillsDataRaw,
        init_script: initScript,
        layout_type: layoutType || "default",
        preview_urls: previewUrls,
        runtime_provider: runtimeProvider.trim().toLowerCase(),
      })
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["prod-agents", "list"] })
      setShowCreateDialog(false)
      setEditingRecordId(null)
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
        activeKey={activePanel}
        onGoSolution={() => setLocation("/studio/prod_solution/")}
        onGoAgent={() => {
          setActivePanel("agent")
          setLocation("/studio/prod_agents")
        }}
        onGoSkill={() => {
          setActivePanel("skill")
          setLocation("/studio/prod_agents/skills")
        }}
        onGoUser={() => {
          setActivePanel("user")
          setLocation("/studio/prod_users")
        }}
        onGoWork={() => {
          setActivePanel("work")
          setLocation("/studio/prod_workspaces")
        }}
        onGoDesign={() => {
          setActivePanel("design")
          setLocation("/studio/prod_agents/design")
        }}
      />
      <section className="flex-1 overflow-hidden shadow-xl">
        {activePanel === "skill" ? (
          <div className="h-full">
            <div className="min-h-0 overflow-auto border-l border-[hsl(var(--border))] bg-[hsl(var(--card))]">
              <SkillsPage />
            </div>
          </div>
        ) : activePanel === "design" ? (
          <ProdAgentDesignPage />
        ) : (
          <div className="h-full grid grid-cols-1 gap-0 lg:grid-cols-[minmax(200px,240px)_minmax(600px,1fr)]">
            <div className="min-h-0 bg-[hsl(var(--card))] p-4">
              <div className="mb-3 flex items-center justify-between">
                <div className="text-sm font-medium">智能体列表</div>
                <button
                  type="button"
                  className="rounded bg-[hsl(var(--primary))] px-3 py-1.5 text-xs text-[hsl(var(--primary-foreground))]"
                  onClick={() => {
                    setEditingRecordId(null)
                    setShowCreateDialog(true)
                  }}
                >
                  创建智能体
                </button>
              </div>
              {agentListQuery.isLoading ? (
                <div className="text-xs text-[hsl(var(--muted-foreground))]">加载中...</div>
              ) : agentListQuery.isError ? (
                <div className="text-xs text-red-500">{agentListQuery.error.message}</div>
              ) : bladeaiAgents.length === 0 ? (
                <div className="text-xs text-[hsl(var(--muted-foreground))]">暂无 bladeai 运行时智能体</div>
              ) : (
                <div className="max-h-full overflow-y-auto space-y-1.5 pr-1">
                  {bladeaiAgents.map((item) => (
                    <div
                      key={item.id}
                      className={`group w-full rounded border px-2 py-1 text-xs ${
                        routeAgentId === item.id ? "border-[hsl(var(--primary))]" : ""
                      }`}
                    >
                      <button
                        type="button"
                        className="w-full rounded-sm text-left hover:bg-[hsl(var(--muted)/0.2)]"
                        onClick={() => {
                          setActiveDetailTab("info")
                          setLocation(`/studio/prod_agents/${item.id}`)
                        }}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="truncate font-medium leading-5">{item.name}</div>
                        </div>
                        <div className="truncate text-[11px] leading-4 text-[hsl(var(--muted-foreground))]">{item.id}</div>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            {selectedAgent ? (
            <div className="min-h-0 border-l border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
              <div className="mb-3 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className="text-sm font-medium">智能体详情</div>
                </div>
              </div>
              <div className="mb-3 inline-flex items-center rounded border border-[hsl(var(--border))] p-0.5 text-xs">
                {detailTabs.map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    className={`rounded px-2 py-1 ${
                      activeDetailTab === value
                        ? "bg-[hsl(var(--muted))] text-[hsl(var(--foreground))]"
                        : "text-[hsl(var(--muted-foreground))]"
                    }`}
                    onClick={() => setActiveDetailTab(value as AgentDetailTab)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {activeDetailTab === "info" ? (
                <div className="max-h-full space-y-3 overflow-auto rounded bg-[hsl(var(--muted)/0.2)] p-3">
                  <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                    <div>
                      <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">名称</div>
                      <div className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm">
                        {selectedAgent.name}
                      </div>
                    </div>
                    <div>
                      <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">
                        {isGeneralAssistant(selectedAgent) ? "类型" : "参与工作"}
                      </div>
                      <div className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm">
                        {isGeneralAssistant(selectedAgent) ? "内置通用助手" : "业务智能体"}
                      </div>
                    </div>
                  </div>
                  <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <div className="text-xs text-[hsl(var(--muted-foreground))]">参与工作</div>
                      <button
                        type="button"
                        className="inline-flex h-7 items-center gap-1 rounded border border-[hsl(var(--border))] px-2 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:opacity-60"
                        disabled={refreshWorkspaceReferenceMutation.isPending}
                        onClick={() => refreshWorkspaceReferenceMutation.mutate()}
                        title="刷新参与工作"
                      >
                        <RefreshCw className={`h-3 w-3 ${refreshWorkspaceReferenceMutation.isPending ? "animate-spin" : ""}`} />
                        刷新
                      </button>
                    </div>
                    <div className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2">
                      {workspaceReferenceQuery.isLoading ? (
                        <div className="text-xs text-[hsl(var(--muted-foreground))]">检查工作区使用情况中...</div>
                      ) : workspaceReferenceQuery.isError || refreshWorkspaceReferenceMutation.isError ? (
                        <div className="text-xs text-red-500">参与工作检查失败</div>
                      ) : (workspaceReferenceQuery.data?.items ?? []).length ? (
                        <div className="grid grid-cols-2 gap-1.5">
                          {(workspaceReferenceQuery.data?.items ?? []).map((workspace) => (
                            <div
                              key={workspace.id}
                              className="min-w-0 rounded border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1.5"
                            >
                              <div className="truncate text-xs font-medium">{workspace.name}</div>
                              {workspace.slug ? (
                                <div className="truncate text-[11px] text-[hsl(var(--muted-foreground))]">
                                  {workspace.slug}
                                </div>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="text-xs text-[hsl(var(--muted-foreground))]">暂无参与工作</div>
                      )}
                    </div>
                  </div>
                  {isGeneralAssistant(selectedAgent) ? (
                    <div className="text-xs text-[hsl(var(--muted-foreground))]">
                      内置通用助手可直接运行，也可以在工作区中作为默认助手添加。
                    </div>
                  ) : null}
                </div>
              ) : null}
              {activeDetailTab === "definition" && !isGeneralAssistant(selectedAgent) ? (
                <>
                  <div className="mb-2 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      className="rounded-md border border-[hsl(var(--border))] px-2 py-1 text-xs"
                      onClick={() => {
                        if (!selectedAgent) return
                        openEditDialog(selectedAgent)
                      }}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 rounded-md border border-[hsl(var(--border))] px-2 py-1 text-xs text-[hsl(var(--destructive))]"
                      disabled={deleteMutation.isPending}
                      onClick={() => {
                        if (!window.confirm(`确认删除智能体“${selectedAgent.name}”？将同时归档实例。`)) return
                        deleteMutation.mutate(selectedAgent.id)
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      删除
                    </button>
                  </div>
              <div className="max-h-full space-y-3 overflow-auto rounded bg-[hsl(var(--muted)/0.2)] p-3">
                  <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
                    <div>
                      <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">名称</div>
                      <div className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm">{selectedAgent.name}</div>
                    </div>
                    <div>
                      <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">Solution</div>
                      <div className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm break-all">{selectedAgent.solution_id}</div>
                    </div>
                    <div>
                      <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">BizRole</div>
                      <div className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm break-all">{selectedAgent.biz_role_id}</div>
                    </div>
                    <div>
                      <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">运行时提供方（provider）</div>
                      <div className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm">{selectedAgent.runtime_provider}</div>
                    </div>
                    <div>
                      <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">初始模式（initial_mode）</div>
                      <div className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm">{selectedAgent.initial_mode ?? ""}</div>
                    </div>
                    <div>
                      <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">布局类型（layout_type）</div>
                      <div className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm">{selectedAgent.layout_type}</div>
                    </div>
                  </div>
                  <div>
                    <div className="mb-1 text-sm font-medium">智能体模板</div>
                    <div className="max-h-[38vh] overflow-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 font-mono text-xs leading-5">
                      <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                        {selectedAgent.agent_template || "暂无模板"}
                      </div>
                    </div>
                  </div>
                  <div>
                    <div className="mb-2 flex items-center justify-between">
                      <div className="text-sm font-medium">技能</div>
                      <div className="text-xs text-[hsl(var(--muted-foreground))]">
                        {selectedAgent.skills_data_raw && Object.keys(selectedAgent.skills_data_raw).length > 0 ? "内嵌" : "外部引用"}
                      </div>
                    </div>
                    {selectedAgent.skills_data_raw && Object.keys(selectedAgent.skills_data_raw).length > 0 ? (
                      <div className="space-y-2">
                        {Object.entries(selectedAgent.skills_data_raw).map(([key, value]) => (
                          <div key={key} className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2">
                            <div className="text-xs font-medium">{key}</div>
                            <div className="mt-1 whitespace-pre-wrap break-words text-xs text-[hsl(var(--muted-foreground))] [overflow-wrap:anywhere]">{value}</div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="flex min-h-10 flex-wrap gap-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2">
                        {selectedAgent.skills.length > 0 ? selectedAgent.skills.map((skillId) => (
                          <span key={skillId} className="inline-flex items-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--accent))] px-2 py-1 text-xs">
                            {skillId}
                          </span>
                        )) : <span className="text-xs text-[hsl(var(--muted-foreground))]">暂无技能</span>}
                      </div>
                    )}
                  </div>
                  <div>
                    <div className="mb-1 text-sm font-medium">初始化脚本</div>
                    <div className="max-h-[24vh] overflow-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 font-mono text-xs leading-5">
                      <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                        {selectedAgent.init_script || "暂无初始化脚本"}
                      </div>
                    </div>
                  </div>
                  <div>
                    <div className="mb-1 text-sm font-medium">预览地址</div>
                    <div className="space-y-2">
                      {selectedAgent.preview_urls.length > 0 ? selectedAgent.preview_urls.map((item) => (
                        <div key={`${item.name}__${item.url}`} className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2 text-xs">
                          <div className="font-medium">{item.name}</div>
                          <div className="mt-1 truncate text-[hsl(var(--muted-foreground))]">{item.url}</div>
                        </div>
                      )) : <div className="text-xs text-[hsl(var(--muted-foreground))]">暂无预览地址</div>}
                    </div>
                  </div>
                </div>
                </>
              ) : null}
              {activeDetailTab === "run" ? (
                <div className="max-h-full overflow-auto rounded bg-[hsl(var(--muted)/0.2)] p-3">
                  <div className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-4">
                    <div className="mb-3 text-sm font-medium">{selectedAgent.name}</div>
                    <button
                      type="button"
                      className="inline-flex items-center gap-2 rounded-md bg-[hsl(var(--primary))] px-3 py-2 text-sm text-[hsl(var(--primary-foreground))] disabled:opacity-50"
                      onClick={() => startSessionMutation.mutate(selectedAgent.id)}
                      disabled={startSessionMutation.isPending}
                    >
                      <Play className="h-4 w-4" />
                      {startSessionMutation.isPending ? "启动中..." : "运行"}
                    </button>
                    {startSessionMutation.isError ? (
                      <div className="mt-3 text-xs text-red-500">{startSessionMutation.error.message}</div>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
            ) : (
              <div className="min-h-0 border-l border-[hsl(var(--border))] bg-[hsl(var(--card))]" />
            )}
          </div>
        )}
      </section>

      <Dialog open={showCreateDialog} onOpenChange={setShowCreateDialog}>
        <DialogContent
          showCloseButton={false}
          className="w-full max-w-6xl p-5"
          // 模板/技能/初始化脚本/预览地址这些字段是本地草稿，只有显式关闭才提交/丢弃；
          // 之前手写的遮罩本来就没接点击外部/Esc 关闭，不能让 Radix 默认接管。
          onEscapeKeyDown={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
            <div className="flex items-center justify-between">
              <DialogTitle className="text-lg font-medium">{isEditMode ? "编辑智能体" : "创建智能体（初版）"}</DialogTitle>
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
                  <button type="button" className="block w-full py-2 text-left hover:text-[hsl(var(--primary))]" onClick={() => scrollToSection("template")}>智能体模板</button>
                  <div className="border-t border-[hsl(var(--border))]" />
                  <button type="button" className="block w-full py-2 text-left hover:text-[hsl(var(--primary))]" onClick={() => scrollToSection("skills")}>技能</button>
                  <div className="border-t border-[hsl(var(--border))]" />
                  <button type="button" className="block w-full py-2 text-left hover:text-[hsl(var(--primary))]" onClick={() => scrollToSection("init_script")}>初始化脚本</button>
                  <div className="border-t border-[hsl(var(--border))]" />
                  <button type="button" className="block w-full py-2 text-left hover:text-[hsl(var(--primary))]" onClick={() => scrollToSection("preview")}>预览地址</button>
                </div>
                <div className="mt-6 space-y-2">
                  <button type="button" className="w-full rounded-md border border-[hsl(var(--border))] px-3 py-2 text-sm" onClick={() => setShowCreateDialog(false)}>取消</button>
                  <button
                    type="button"
                    className="w-full rounded-md bg-[hsl(var(--primary))] px-3 py-2 text-sm text-[hsl(var(--primary-foreground))] disabled:opacity-50"
                    disabled={
                      (isEditMode ? updateMutation.isPending : createMutation.isPending)
                      || !name.trim()
                      || !solutionId.trim()
                      || !runtimeProvider.trim()
                    }
                    onClick={() => {
                      if (isEditMode && editingRecordId) {
                        updateMutation.mutate(editingRecordId)
                        return
                      }
                      createMutation.mutate()
                    }}
                  >
                    {isEditMode
                      ? (updateMutation.isPending ? "保存中..." : "保存修改")
                      : (createMutation.isPending ? "创建中..." : "确认创建")}
                  </button>
                </div>
              </aside>

              <div className="max-h-[72vh] overflow-y-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-3">
                <div ref={basicSectionRef} className="grid scroll-mt-2 grid-cols-1 gap-3 lg:grid-cols-3">
                  <div className="lg:col-span-3 text-sm font-medium">基本</div>
                  <div className="lg:col-span-2" ref={iconMenuRef}>
                    <span className="mb-1 block text-xs text-[hsl(var(--muted-foreground))]">名称</span>
                    <div className="flex items-center gap-2">
                      <div className="relative">
                        <button
                          type="button"
                          className="inline-flex h-10 w-12 items-center justify-center rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] text-[hsl(var(--foreground))]"
                          onClick={() => setIconMenuOpen((open) => !open)}
                          aria-label="选择图标"
                        >
                          {icon ? (
                            (() => {
                              const found = CUSTOM_ICON_OPTIONS.find((item) => item.value === icon)
                              const Icon = found?.icon ?? Sparkles
                              return <Icon size={16} />
                            })()
                          ) : (
                            <span className="text-[10px] text-[hsl(var(--muted-foreground))]">无</span>
                          )}
                        </button>
                        {iconMenuOpen ? (
                          <div className="absolute left-0 top-full z-20 mt-2 w-[220px] grid grid-cols-5 gap-2 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2.5 shadow-lg">
                            <button
                              type="button"
                              className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-transparent text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
                              onClick={() => {
                                setIcon("")
                                setIconMenuOpen(false)
                              }}
                              title="无图标"
                            >
                              ×
                            </button>
                            {CUSTOM_ICON_OPTIONS.map((item) => {
                              const Icon = item.icon
                              return (
                                <button
                                  key={item.value}
                                  type="button"
                                  title={item.label}
                                  className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-transparent text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
                                  onClick={() => {
                                    setIcon(item.value)
                                    setIconMenuOpen(false)
                                  }}
                                >
                                  <Icon size={14} />
                                </button>
                              )
                            })}
                          </div>
                        ) : null}
                      </div>
                      <input className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]" value={name} onChange={(e) => setName(e.target.value)} placeholder="智能体名称" required />
                    </div>
                  </div>
                  <div>
                    <span className="mb-1 block text-xs text-[hsl(var(--muted-foreground))]">Solution</span>
                    <div className="relative">
                      <input
                        className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 pr-9 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                        value={solutionId}
                        onChange={(e) => handleSolutionChange(e.target.value.trim())}
                        placeholder="请输入 solution_id"
                        onFocus={() => setShowSolutionOptions(false)}
                      />
                      <button
                        type="button"
                        className="absolute right-1 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                        onClick={() => setShowSolutionOptions((prev) => !prev)}
                        aria-label="选择已有方案"
                      >
                        <ChevronDown size={14} />
                      </button>
                      {showSolutionOptions ? (
                        <div className="absolute left-0 right-0 top-10 z-20 max-h-44 overflow-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-lg">
                          {solutionOptions.map((item) => (
                            <button
                              key={item.id}
                              type="button"
                              className="flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-[hsl(var(--accent))]"
                              onClick={() => {
                                handleSolutionChange(item.id)
                                setShowSolutionOptions(false)
                              }}
                            >
                              <span className="truncate">{item.name}</span>
                              <span className="ml-2 truncate text-xs text-[hsl(var(--muted-foreground))]">
                                {item.id}
                              </span>
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </div>
                  <div>
                    <span className="mb-1 block text-xs text-[hsl(var(--muted-foreground))]">BizRole</span>
                    <input
                      className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                      value={bizRoleId}
                      onChange={(e) => setBizRoleId(e.target.value)}
                      placeholder="default"
                    />
                  </div>
                  <div>
                    <span className="mb-1 block text-xs text-[hsl(var(--muted-foreground))]">运行时提供方（runtime_provider）</span>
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
                    <span className="mb-1 block text-xs text-[hsl(var(--muted-foreground))]">初始模式（initial_mode）</span>
                    <select
                      className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                      value={initialMode}
                      onChange={(e) => setInitialMode(e.target.value)}
                    >
                      <option value="executing">executing</option>
                    </select>
                  </div>
                  <div>
                    <span className="mb-1 block text-xs text-[hsl(var(--muted-foreground))]">布局类型（layout_type）</span>
                    <select
                      className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                      value={layoutType}
                      onChange={(e) => setLayoutType(e.target.value)}
                    >
                      {STUDIO_LAYOUT_TYPES.map((item) => (
                        <option key={item.id} value={item.id}>{item.id}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <div ref={templateSectionRef} className="mt-4 scroll-mt-2 space-y-2">
                  <div className="text-sm font-medium">智能体模板</div>
                  <div>
                    <textarea className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm font-mono outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]" rows={6} value={agentTemplate} onChange={(e) => setAgentTemplate(e.target.value)} />
                  </div>
                </div>

                <div ref={skillsSectionRef} className="mt-4 scroll-mt-2">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <div className="text-sm font-medium">技能</div>
                    <div className="flex gap-2">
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
                        内嵌
                      </button>
                    </div>
                  </div>
                  {skillInputMode === "external" ? (
                    <div className="relative">
                      <div className="flex min-h-10 flex-wrap items-center gap-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2">
                        {selectedSkills.map((skillId) => (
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
                        ))}
                        <input
                          className="h-8 min-w-[220px] flex-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2.5 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                          placeholder={selectedSkills.length === 0 ? "搜索 skill（例如 sf_module）" : "继续输入搜索并添加"}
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
                      </div>
                      {selectedSkills.length === 0 ? (
                        <div className="mt-2 text-xs text-[hsl(var(--muted-foreground))]">暂无已选技能</div>
                      ) : null}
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
                    </div>
                  ) : (
                    <div className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2 space-y-2">
                      <div className="flex min-h-10 flex-wrap items-center gap-2">
                        {rawSkillRows
                          .map((row, index) => ({ row, index }))
                          .filter(({ row }) => row.name.trim() || row.content.trim())
                          .map(({ row, index }) => (
                            <button
                              key={`${index}-raw-skill-chip`}
                              type="button"
                              className={`inline-flex items-center gap-1 rounded-full border px-2 py-1 text-xs ${
                                editingRawSkillIndex === index
                                  ? "border-[hsl(var(--primary))] bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
                                  : "border-[hsl(var(--border))] bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
                              }`}
                              onClick={() => setEditingRawSkillIndex(index)}
                            >
                              <span>{row.name.trim() || `skill-${index + 1}`}</span>
                            </button>
                          ))}
                        {rawSkillRows.every((row) => !row.name.trim() && !row.content.trim()) ? (
                          <span className="text-xs text-[hsl(var(--muted-foreground))]">暂无原文技能</span>
                        ) : null}
                        <button
                          type="button"
                          className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-sm"
                          onClick={() => {
                            addRawSkillRow()
                            setEditingRawSkillIndex(rawSkillRows.length)
                          }}
                          aria-label="添加 Skill"
                        >
                          +
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                <div ref={initScriptSectionRef} className="mt-4 scroll-mt-2 space-y-2">
                  <div className="text-sm font-medium">初始化脚本</div>
                  <div>
                    <textarea className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm font-mono outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]" rows={4} value={initScript} onChange={(e) => setInitScript(e.target.value)} />
                  </div>
                </div>

                <div ref={previewSectionRef} className="mt-4 scroll-mt-2">
                  <div className="mb-2 flex items-center justify-between">
                    <div className="text-sm font-medium">预览地址</div>
                    <button
                      type="button"
                      className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-sm"
                      onClick={addPreviewRow}
                      aria-label="新增地址"
                    >
                      +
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
        </DialogContent>
      </Dialog>
      <Dialog
        open={showCreateDialog && editingRawSkillIndex !== null && Boolean(rawSkillRows[editingRawSkillIndex ?? -1])}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setEditingRawSkillIndex(null)
        }}
      >
        <DialogContent showCloseButton={false} className="w-full max-w-2xl p-4">
          {editingRawSkillIndex !== null && rawSkillRows[editingRawSkillIndex] ? (
            <>
              <div className="mb-3 flex items-center justify-between">
                <DialogTitle className="text-sm font-medium">编辑原文技能</DialogTitle>
                <button
                  type="button"
                  className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                  onClick={() => setEditingRawSkillIndex(null)}
                >
                  <X size={16} />
                </button>
              </div>
              <div className="space-y-2">
                <input
                  className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  placeholder="skill name"
                  value={rawSkillRows[editingRawSkillIndex]?.name ?? ""}
                  onChange={(e) => setRawSkillField(editingRawSkillIndex, "name", e.target.value)}
                />
                <textarea
                  className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm font-mono outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  rows={10}
                  placeholder="skill content"
                  value={rawSkillRows[editingRawSkillIndex]?.content ?? ""}
                  onChange={(e) => setRawSkillField(editingRawSkillIndex, "content", e.target.value)}
                />
                <div className="flex justify-between">
                  <button
                    type="button"
                    className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-1.5 text-xs"
                    onClick={() => removeRawSkillRow(editingRawSkillIndex)}
                  >
                    删除
                  </button>
                  <button
                    type="button"
                    className="rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs text-[hsl(var(--primary-foreground))]"
                    onClick={() => setEditingRawSkillIndex(null)}
                  >
                    完成
                  </button>
                </div>
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  )
}

function isGeneralAssistant(item: ProdAgentRecord | null): boolean {
  return (
    item?.id === "bladeai-general-assistant" ||
    (item as { is_general_assistant?: boolean } | null)?.is_general_assistant === true
  )
}
