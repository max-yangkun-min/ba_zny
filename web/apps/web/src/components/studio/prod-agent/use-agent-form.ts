import { useSkillIdFilter } from "@/agent/hooks/use-skills"
import { visibleSkills } from "@blade-hq/agent-react/internal"
import { type ProdAgentCatalogSolution, type ProdAgentRecord, skillsApi } from "@/agent"
import { useRenderModeStore } from "@/stores/render-mode-store"
import { useEffect, useState } from "react"
import { getSupportedStudioLayoutType } from "./layout-types"

export const DEFAULT_AGENT_TEMPLATE = `你是智能体

当前会话：{{ session.id }}

## 核心工作流

## 注意事项`

export type SkillInputMode = "external" | "raw"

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

/**
 * 创建/编辑智能体对话框的表单草稿。状态放在页面层：关掉对话框再打开仍保留上次填的内容
 * （与拆分前一致）；编辑已有智能体时用 `loadRecord` 灌入。
 */
export function useAgentForm(catalogSolutions: ProdAgentCatalogSolution[]) {
  const [name, setName] = useState("")
  const [icon, setIcon] = useState("")
  const [runtimeProvider, setRuntimeProvider] = useState("bladeai")
  const [solutionId, setSolutionId] = useState("")
  const [bizRoleId, setBizRoleId] = useState("default")
  const [agentTemplate, setAgentTemplate] = useState(DEFAULT_AGENT_TEMPLATE)
  const [initialMode, setInitialMode] = useState("executing")
  const [skillInputMode, setSkillInputMode] = useState<SkillInputMode>("external")
  const [selectedSkills, setSelectedSkills] = useState<string[]>([])
  const filterSkillIds = useSkillIdFilter()
  const visibleSelectedSkills = filterSkillIds(selectedSkills)
  const renderMode = useRenderModeStore((state) => state.renderMode)
  const [skillQuery, setSkillQuery] = useState("")
  const [skillSearchLoading, setSkillSearchLoading] = useState(false)
  const [skillOptions, setSkillOptions] = useState<Array<{ skillId: string; displayName: string }>>([])
  const [rawSkillRows, setRawSkillRows] = useState<Array<{ name: string; content: string }>>([{ name: "", content: "" }])
  const [editingRawSkillIndex, setEditingRawSkillIndex] = useState<number | null>(null)
  const [initScript, setInitScript] = useState("")
  const [layoutType, setLayoutType] = useState("default")
  const [previewRows, setPreviewRows] = useState<Array<{ name: string; url: string }>>([{ name: "", url: "" }])

  function loadRecord(record: ProdAgentRecord) {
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
  }

  function handleSolutionChange(next: string) {
    setSolutionId(next)
    const found = catalogSolutions.find((item) => item.id === next)
    if (found) {
      setLayoutType(getSupportedStudioLayoutType(found.layout_type))
      setInitialMode(found.initial_mode || "executing")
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
    setSkillOptions([])
    const timer = window.setTimeout(async () => {
      try {
        const results = await skillsApi.searchSkills(query, 8, undefined, renderMode === "developer")
        if (cancelled) return
        const normalized = normalizeSkillSearchResults(visibleSkills(results, renderMode)).filter(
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
  }, [skillQuery, selectedSkills, renderMode])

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

  function dismissSkillOptions() {
    setSkillOptions([])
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

  /** 提交时的技能与预览地址（创建与编辑共用）。 */
  function buildSubmission() {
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
    return { skills, skillsDataRaw, previewUrls }
  }

  return {
    name,
    setName,
    icon,
    setIcon,
    runtimeProvider,
    setRuntimeProvider,
    solutionId,
    handleSolutionChange,
    bizRoleId,
    setBizRoleId,
    agentTemplate,
    setAgentTemplate,
    initialMode,
    setInitialMode,
    skillInputMode,
    setSkillInputMode,
    visibleSelectedSkills,
    skillQuery,
    setSkillQuery,
    skillSearchLoading,
    skillOptions,
    addSkill,
    removeSkill,
    dismissSkillOptions,
    rawSkillRows,
    editingRawSkillIndex,
    setEditingRawSkillIndex,
    addRawSkillRow,
    removeRawSkillRow,
    setRawSkillField,
    initScript,
    setInitScript,
    layoutType,
    setLayoutType,
    previewRows,
    addPreviewRow,
    removePreviewRow,
    setPreviewField,
    loadRecord,
    buildSubmission,
  }
}

export type AgentForm = ReturnType<typeof useAgentForm>
