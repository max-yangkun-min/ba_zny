import { apiFetch } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { SolutionMermaidDiagram } from "./SolutionMermaidDiagram"
import {
  BookOpen,
  Bot,
  ChevronDown,
  ChevronRight,
  Code2,
  Database,
  FileCode,
  FileText,
  GitBranch,
  ListChecks,
  ListOrdered,
  Loader2,
  ScrollText,
  Share2,
  Sparkles,
  Tag,
  Terminal,
  User,
  Wrench,
  X,
  CheckCircle2,
  AlertCircle,
} from "lucide-react"
import { useMemo, useState, useEffect, useRef, useCallback } from "react"
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  type Edge,
  type EdgeProps,
  Handle,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
  ReactFlowProvider,
  getBezierPath,
  useReactFlow,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"

type MeasuredSize = { width: number; height: number }
type MeasuredMap = Record<string, MeasuredSize>

// ===== Types =====

interface SolutionInfo {
  id: string
  name: string
  description: string
}

interface RoleInfo {
  id: string
  name: string
  description: string
  initial_message: string
  local_skills: string[]
  imported_skills: string[]
  prompt_summary: string
  prompt_full: string
  has_prompt: boolean
}

interface SkillInfo {
  id: string
  name: string
  description: string
  summary: string
  step_count: number
  tools: string[]
}

interface ResourceInfo {
  id: string
  name: string
  type: string
  subtype: string
  description: string
  file_path?: string
  source_dir?: string
  content?: string | null
  content_type?: string
  size_bytes?: number
  content_truncated?: boolean
}

// 单个工具的详细信息（AST 解析得到，名字 + 描述 + 参数列表）
interface ToolDetail {
  name: string
  display_name: string
  description: string
  params: string[]
}

// 单个脚本（文件名 + 脚本类型）
interface ScriptInfo {
  name: string
  kind: "shell" | "python" | "other"
}

// 工作流程的单个步骤
interface StepInfo {
  n: number
  label: string
}

// 资源（绑定在 skill 上，作为 skill 卡的详情用）
interface SkillResourceInfo {
  id: string
  name: string
  type: string
  subtype: string
  description: string
}

// SkillNode 卡片上展示的所有字段（后端 /solution-relationship-graph 返回）
// 卡片只用「轻量字段」（name/description + 数量徽标 + 来源），详情面板会用更多。
// 加 `[key: string]: unknown` 让类型兼容 ReactFlow 的 `Node<T>` 约束。
interface SkillNodeData {
  // 卡片字段（同时也是 SkillInfo 公共字段）
  id: string
  dir: string
  name: string
  description: string
  summary: string
  tool_count: number
  script_count: number
  resource_count: number
  step_count: number
  reference_count: number
  data_file_count: number
  has_tools: boolean
  has_scripts: boolean
  has_resources: boolean
  has_steps: boolean
  has_mermaid: boolean
  has_references: boolean
  has_data_files: boolean
  has_versions: boolean
  is_builtin: boolean
  source: "imported" | "builtin" | "local"
  source_label: string
  origin_skill_id: string | null

  // 详情面板才用到的扩展字段（卡片上不渲染）
  tools: string[]                    // 兼容旧字段
  tool_details: ToolDetail[]
  scripts: ScriptInfo[]
  skill_resources: SkillResourceInfo[]
  steps: StepInfo[]
  mermaid: string | null
  sections: Record<string, string>
  frontmatter_keys: string[]

  // BladeHub 特有字段
  latest_version: string | null
  release_version: string | null
  version_count: number
  versions: Array<{ version: string; created_at: string }>
  references: string[]
  data_files: string[]
  has_versions_dir: boolean
  has_command_md: boolean
  entry_file: string
  sandbox_type: string | null
  allowed_tools: string[]

  // ReactFlow 的 Node<T> 要求 data 满足 Record<string, unknown>
  [key: string]: unknown
}

interface RelationshipInfo {
  source_type: string
  source_id: string
  target_type: string
  target_id: string
  relation: string
  implicit?: boolean
}

interface GraphData {
  solution: SolutionInfo
  roles: RoleInfo[]
  skills: SkillInfo[]
  resources: ResourceInfo[]
  relationships: RelationshipInfo[]
}

// ===== Hooks =====

function useRelationshipGraph(sessionId: string | undefined) {
  return useQuery({
    queryKey: ["solution-relationship-graph", sessionId],
    queryFn: async () => {
      if (!sessionId) return null
      return apiFetch<GraphData>(
        `/api/sessions/${encodeURIComponent(sessionId)}/solution-relationship-graph`,
      )
    },
    enabled: !!sessionId,
  })
}

// ===== Layout helpers =====

const NODE_WIDTH = 260
const _COL_GAP = 80
const _ROW_GAP = 40
const DEFAULT_NODE_HEIGHT = 110
const EDGE_STROKE_WIDTH = 1.75

/** 关系图谱列配色：每列固定一组浅色底 + 强调色 */
type GraphPalette = {
  soft: string
  accent: string
  muted: string
}

const GRAPH_SOLUTION_THEME: GraphPalette = {
  soft: "#F7DDDE",
  accent: "#E7979C",
  muted: "#C97B80",
}

const GRAPH_ROLE_THEME: GraphPalette = {
  soft: "#D4F2F4",
  accent: "#34BDC4",
  muted: "#2A9FA5",
}

const GRAPH_SKILL_THEME: GraphPalette = {
  soft: "#FFEEDE",
  accent: "#FF7200",
  muted: "#E56500",
}

/** 资源列：淡紫丁香，与粉/青/橙三列协调 */
const GRAPH_RESOURCE_THEME: GraphPalette = {
  soft: "#F3E8F7",
  accent: "#BA8AD4",
  muted: "#9A6BB8",
}

function hexAlpha(hex: string, alpha: number): string {
  const h = hex.replace("#", "")
  const r = Number.parseInt(h.slice(0, 2), 16)
  const g = Number.parseInt(h.slice(2, 4), 16)
  const b = Number.parseInt(h.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function columnCardStyle(soft: string, accent: string, borderAlpha = 0.42) {
  return {
    border: `1px solid ${hexAlpha(accent, borderAlpha)}`,
    background: `linear-gradient(to bottom right, ${soft}, ${hexAlpha(accent, 0.2)})`,
  } as const
}

/**
 * 角色连线专用色板：独立于卡片列色，偏明亮柔和，白底上清晰不沉闷。
 */
const ROLE_EDGE_PALETTE = [
  "#72C8E0", // 晴空蓝
  "#BCA8EE", // 浅薰衣草
  "#82DCA8", // 薄荷绿
  "#F5B07A", // 浅杏橙
  "#62D8D8", // 浅水青
  "#EEA8C0", // 浅樱粉
  "#92B8F5", // 天青蓝
  "#ECC878", // 浅金杏
  "#72DCC4", // 海沫绿
  "#C8AAEE", // 淡紫
] as const

function roleEdgeColor(roleIndex: number): string {
  return ROLE_EDGE_PALETTE[roleIndex % ROLE_EDGE_PALETTE.length]
}

type RoleBezierEdgeData = {
  curvature?: number
}

function shiftAlongLine(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  distance: number,
) {
  const dx = toX - fromX
  const dy = toY - fromY
  const len = Math.hypot(dx, dy) || 1
  return {
    x: fromX + (dx / len) * distance,
    y: fromY + (dy / len) * distance,
  }
}

/** 贝塞尔连线 + 起止灰色空心圆点；线止于圆点边缘，不穿过圆心 */
function RoleBezierEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  data,
}: EdgeProps<Edge<RoleBezierEdgeData>>) {
  const curvature = typeof data?.curvature === "number" ? data.curvature : 0.32
  const dotRadius = 3.5
  const dotStroke = 1
  const dotBorder = "hsl(var(--muted-foreground) / 0.55)"
  const trim = dotRadius + dotStroke / 2

  const trimmedSource = shiftAlongLine(sourceX, sourceY, targetX, targetY, trim)
  const trimmedTarget = shiftAlongLine(targetX, targetY, sourceX, sourceY, trim)

  const [edgePath] = getBezierPath({
    sourceX: trimmedSource.x,
    sourceY: trimmedSource.y,
    sourcePosition,
    targetX: trimmedTarget.x,
    targetY: trimmedTarget.y,
    targetPosition,
    curvature,
  })

  const endpointDot = (cx: number, cy: number, key: string) => (
    <circle
      key={key}
      cx={cx}
      cy={cy}
      r={dotRadius}
      fill="none"
      stroke={dotBorder}
      strokeWidth={dotStroke}
    />
  )

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        style={{ ...style, strokeLinecap: "butt" }}
        interactionWidth={12}
      />
      {endpointDot(sourceX, sourceY, `${id}-source-dot`)}
      {endpointDot(targetX, targetY, `${id}-target-dot`)}
    </>
  )
}

const edgeTypes = {
  roleBezier: RoleBezierEdge,
}

function GraphHandles({
  showSource = true,
  showTarget = true,
}: {
  showSource?: boolean
  showTarget?: boolean
}) {
  const handleClass =
    "!pointer-events-none !h-2 !w-2 !min-h-0 !min-w-0 !border-0 !bg-transparent !opacity-0"

  return (
    <>
      {showTarget ? <Handle type="target" position={Position.Left} className={handleClass} /> : null}
      {showSource ? <Handle type="source" position={Position.Right} className={handleClass} /> : null}
    </>
  )
}

function nodeDimensions(id: string, measured: MeasuredMap) {
  return {
    width: measured[id]?.width ?? NODE_WIDTH,
    height: measured[id]?.height ?? DEFAULT_NODE_HEIGHT,
  }
}

// Hook: attach a ResizeObserver to a node root element and report measured size.
function useNodeMeasurement<E extends HTMLElement>(
  id: string,
  onMeasured: ((id: string, size: MeasuredSize) => void) | undefined,
): (el: E | null) => void {
  const elRef = useRef<E | null>(null)
  const cbRef = useRef(onMeasured)
  cbRef.current = onMeasured

  const setRef = useCallback((el: E | null) => {
    elRef.current = el
  }, [])

  useEffect(() => {
    const el = elRef.current
    if (!el) return
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      cbRef.current?.(id, { width: entry.contentRect.width, height: entry.contentRect.height })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [id])

  return setRef
}

function buildNodesAndEdges(
  data: GraphData,
  measured: MeasuredMap,
  reportMeasured: (id: string, size: MeasuredSize) => void,
  layout: { cardW: number; hGap: number; startX: number },
  viewportH?: number,
): { nodes: Node[]; edges: Edge[] } {
  const nodes: Node[] = []
  const edges: Edge[] = []
  const solutionNodeId = "solution"

  const { solution, roles, skills, resources } = data

  const cardW = layout.cardW
  const hGap = layout.hGap
  const startX = layout.startX
  const measuredHeight = (id: string, fallback: number) =>
    measured[id]?.height ?? fallback

  const roleIndexById = new Map<string, number>()
  roles.forEach((r, idx) => roleIndexById.set(r.id, idx))
  const skillIndexById = new Map<string, number>()
  skills.forEach((s, idx) => skillIndexById.set(s.id, idx))

  function roleColor(roleId: string) {
    const idx = roleIndexById.get(roleId) ?? 0
    return roleEdgeColor(idx)
  }

  const roleCenter = (roles.length - 1) / 2
  const skillCenter = (skills.length - 1) / 2

  // Vary bezier curvature per role/skill pair so curves fan out instead of overlapping.
  function edgeCurvature(roleId: string, skillId: string) {
    const ri = roleIndexById.get(roleId) ?? 0
    const si = skillIndexById.get(skillId) ?? 0
    const roleSpread = (ri - roleCenter) * 0.14
    const skillSpread = (si - skillCenter) * 0.05
    return Math.max(0.12, Math.min(0.72, 0.32 + roleSpread + skillSpread))
  }

  function findSkillByRef(ref: string) {
    const normalized = ref.trim()
    if (!normalized) return undefined
    return skills.find((skill) => {
      const extended = skill as SkillInfo & { dir?: string }
      return (
        skill.id === normalized ||
        extended.dir === normalized ||
        skill.name === normalized
      )
    })
  }

  function solutionRoleCurvature(roleId: string) {
    const ri = roleIndexById.get(roleId) ?? 0
    return Math.max(0.15, Math.min(0.55, 0.28 + (ri - roleCenter) * 0.08))
  }

  function pushRoleEdge(
    edgeId: string,
    source: string,
    target: string,
    roleId: string,
    curvature: number,
    sourceHandle?: string,
  ) {
    const color = roleColor(roleId)
    edges.push({
      id: edgeId,
      source,
      target,
      ...(sourceHandle ? { sourceHandle } : {}),
      type: "roleBezier",
      data: { curvature },
      style: { stroke: color, strokeWidth: EDGE_STROKE_WIDTH, opacity: 0.9 },
      animated: false,
      zIndex: 1,
    })
  }

  function pushSolutionRoleEdge(roleId: string) {
    pushRoleEdge(
      `edge-solution-role-${roleId}`,
      solutionNodeId,
      `role:${roleId}`,
      roleId,
      solutionRoleCurvature(roleId),
      `to-${roleId}`,
    )
  }

  function pushRoleSkillEdge(roleId: string, skillId: string) {
    pushRoleEdge(
      `edge-role-skill-${roleId}-${skillId}`,
      `role:${roleId}`,
      `skill:${skillId}`,
      roleId,
      edgeCurvature(roleId, skillId),
    )
  }
  // 每列单独配 gap：技能卡片通常短一些，给更大间距看起来更透气；
  // 角色 / 资源卡片描述长，紧一点不显空。
  const roleGap = 54
  const skillGap = 56
  const resourceGap = 48
  const minTop = 28

  // 列偏移：Solution 列 + 角色列 + 技能列 + 资源列
  const colX = [
    startX,                                                              // Solution
    startX + cardW + hGap,                                               // 角色
    startX + cardW + hGap + cardW + hGap,                                // 技能
    startX + cardW + hGap + cardW + hGap + cardW + hGap,                 // 资源
  ]

  function columnContentHeight(ids: string[], gap: number): number {
    if (ids.length === 0) return 0
    const heights = ids.map((id) => measuredHeight(id, DEFAULT_NODE_HEIGHT))
    return heights.reduce((a, b) => a + b, 0) + gap * (ids.length - 1)
  }

  // 给定一组卡片 id 和 gap，返回每张卡片的 Y 坐标（从 startY 开始）。
  function columnY(ids: string[], gap: number, startY: number): number[] {
    const ys: number[] = []
    let cursor = startY
    for (const id of ids) {
      ys.push(cursor)
      cursor += (measuredHeight(id, 110)) + gap
    }
    return ys
  }

  const roleIds = roles.map((r) => `role:${r.id}`)
  const skillIds = skills.map((s) => `skill:${s.id}`)
  const resourceIds = resources.map((r) => `resource:${r.id}`)
  const solutionIds = ["solution"]

  const roleH = columnContentHeight(roleIds, roleGap)
  const skillH = columnContentHeight(skillIds, skillGap)
  const resourceH = columnContentHeight(resourceIds, resourceGap)
  const solutionH = columnContentHeight(solutionIds, 0)

  // 以最高列为准垂直居中整块图谱，各列短于最高列时在块内再居中，保证四栏对齐。
  const maxColumnH = Math.max(solutionH, roleH, skillH, resourceH, DEFAULT_NODE_HEIGHT)

  function columnStartYInBlock(contentH: number): number {
    const blockStartY =
      !viewportH || viewportH <= maxColumnH + minTop * 2
        ? minTop
        : Math.round((viewportH - maxColumnH) / 2)
    return blockStartY + Math.round((maxColumnH - contentH) / 2)
  }

  const solutionStartY = columnStartYInBlock(solutionH)
  const roleYs = columnY(roleIds, roleGap, columnStartYInBlock(roleH))
  const skillYs = columnY(skillIds, skillGap, columnStartYInBlock(skillH))
  const resourceYs = columnY(resourceIds, resourceGap, columnStartYInBlock(resourceH))

  const solutionMeasuredH = measuredHeight(solutionNodeId, DEFAULT_NODE_HEIGHT)
  const roleHandles = roles.map((role, i) => {
    const roleNodeId = `role:${role.id}`
    const roleCenterY = roleYs[i] + measuredHeight(roleNodeId, DEFAULT_NODE_HEIGHT) / 2
    const topPercent =
      solutionMeasuredH > 0
        ? Math.max(10, Math.min(90, ((roleCenterY - solutionStartY) / solutionMeasuredH) * 100))
        : 50
    return { roleId: role.id, topPercent }
  })

  // === Solution 列 ===
  nodes.push({
    id: solutionNodeId,
    type: "solutionNode",
    position: { x: colX[0], y: solutionStartY },
    data: { kind: "solution", roleHandles, ...solution, onMeasured: reportMeasured },
    ...nodeDimensions(solutionNodeId, measured),
    draggable: false,
    selectable: false,
  })

  // === 角色列 ===
  roles.forEach((role, i) => {
    const y = roleYs[i]
    const nodeId = `role:${role.id}`
    nodes.push({
      id: nodeId,
      type: "roleNode",
      position: { x: colX[1], y },
      data: { kind: "role", ...role, onMeasured: reportMeasured },
      ...nodeDimensions(nodeId, measured),
      draggable: false,
      selectable: false,
    })
  })

  // === 技能列 ===
  skills.forEach((skill, i) => {
    const y = skillYs[i]
    const nodeId = `skill:${skill.id}`
    nodes.push({
      id: nodeId,
      type: "skillNode",
      position: { x: colX[2], y },
      data: { kind: "skill", ...skill, onMeasured: reportMeasured },
      ...nodeDimensions(nodeId, measured),
      draggable: false,
      selectable: false,
    })
  })

  // === 资源列 ===
  resources.forEach((resource, i) => {
    const y = resourceYs[i]
    const nodeId = `resource:${resource.id}`
    nodes.push({
      id: nodeId,
      type: "resourceNode",
      position: { x: colX[3], y },
      data: { kind: "resource", ...resource, onMeasured: reportMeasured },
      ...nodeDimensions(nodeId, measured),
      draggable: false,
      selectable: false,
    })
  })

  // 同一角色：Solution → 角色 → 技能，全程同色 + 起止圆点
  for (const role of roles) {
    pushSolutionRoleEdge(role.id)

    const explicitIds = [...(role.local_skills ?? []), ...(role.imported_skills ?? [])]
      .map((id) => String(id).trim())
      .filter(Boolean)

    const matchedSkills = explicitIds
      .map((ref) => findSkillByRef(ref))
      .filter((skill): skill is SkillInfo => Boolean(skill))

    const targetSkills = matchedSkills.length > 0 ? matchedSkills : skills

    for (const skill of targetSkills) {
      pushRoleSkillEdge(role.id, skill.id)
    }
  }

  return { nodes, edges }
}

// ===== Detail Panel =====

type DetailItem = {
  kind: "solution" | "role" | "skill" | "resource"
  data: Record<string, unknown>
}

function DetailPanel({ item, onClose }: { item: DetailItem | null; onClose: () => void }) {
  if (!item) return null

  const { kind, data: rawData } = item
  const d = rawData as Record<string, unknown>
  const desc = d.description as string | undefined
  const name = d.name as string | undefined
  const id = d.id as string | undefined
  const promptFull = (d.prompt_full as string | undefined) || (d.prompt_summary as string | undefined)
  const hasPrompt = Boolean((d.has_prompt as boolean | undefined) ?? promptFull?.trim())
  const localSkills = d.local_skills as string[] | undefined
  const importedSkills = d.imported_skills as string[] | undefined
  const associatedSkills = [...(localSkills ?? []), ...(importedSkills ?? [])]
  const _skillSummary = d.summary as string | undefined
  const _stepCount = d.step_count as number | undefined
  const _tools = d.tools as string[] | undefined
  const rType = d.type as string | undefined
  const subtype = d.subtype as string | undefined
  const filePath = (d.file_path as string | undefined) || id
  const sourceDir = d.source_dir as string | undefined
  const resourceContent = d.content as string | null | undefined
  const contentType = d.content_type as string | undefined
  const sizeBytes = d.size_bytes as number | undefined
  const contentTruncated = Boolean(d.content_truncated)

  const formatBytes = (bytes?: number) => {
    if (bytes == null || Number.isNaN(bytes)) return ""
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }

  return (
    <div className="absolute right-3 top-3 bottom-3 z-20 flex w-[420px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-2xl backdrop-blur-sm animate-in slide-in-from-right-4 fade-in duration-200">
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between border-b border-[hsl(var(--border))] px-4 py-3">
        <div className="flex items-center gap-2">
          {kind === "solution" && (
            <Share2 size={15} style={{ color: GRAPH_SOLUTION_THEME.muted }} />
          )}
          {kind === "role" && (
            <User size={15} style={{ color: GRAPH_ROLE_THEME.muted }} />
          )}
          {kind === "skill" && (
            <BookOpen size={15} style={{ color: GRAPH_SKILL_THEME.muted }} />
          )}
          {kind === "resource" && (
            <Database size={15} style={{ color: GRAPH_RESOURCE_THEME.muted }} />
          )}
          <span className="text-sm font-semibold text-[hsl(var(--foreground))]">
            {kind === "solution" && "Solution 详情"}
            {kind === "role" && "角色详情"}
            {kind === "skill" && "技能详情"}
            {kind === "resource" && "资源详情"}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭详情面板"
          className="flex h-7 w-7 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
        >
          <X size={14} />
        </button>
      </div>

      {/* Content */}
      <div className={`min-h-0 flex-1 p-4 ${kind === "role" || kind === "resource" ? "flex flex-col overflow-hidden" : "overflow-y-auto"}`}>
        {kind === "solution" && (
          <div className="space-y-3">
            <Field label="名称" value={name || ""} />
            <Field label="ID" value={id || ""} />
            {desc && (
              <div>
                <Label>描述</Label>
                <p className="mt-1 text-xs leading-relaxed text-[hsl(var(--muted-foreground))]">{desc}</p>
              </div>
            )}
          </div>
        )}

        {kind === "role" && (
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="shrink-0 space-y-3">
              <Field label="角色名称" value={name || ""} />
              <Field label="ID" value={id || ""} />
              {desc && (
                <div>
                  <Label>职责描述</Label>
                  <p className="mt-1 text-xs leading-relaxed text-[hsl(var(--muted-foreground))]">{desc}</p>
                </div>
              )}
              {associatedSkills.length ? (
                <div>
                  <Label>关联技能</Label>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {associatedSkills.map((s: string) => (
                      <span
                        key={s}
                        className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-400"
                      >
                        <ChevronRight size={10} />
                        {s}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
            {hasPrompt ? (
              <div className="flex min-h-0 flex-1 flex-col">
                <Label>角色提示词</Label>
                <pre className="mt-1.5 min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap rounded-lg border border-[hsl(var(--border))]/60 bg-[hsl(var(--muted))] p-3 font-mono text-[11px] leading-relaxed text-[hsl(var(--foreground))]">
                  {promptFull}
                </pre>
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center rounded-lg border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 px-4 text-center">
                <ScrollText size={20} className="mb-2 text-[hsl(var(--muted-foreground))]/50" />
                <p className="text-xs text-[hsl(var(--muted-foreground))]">尚未配置角色提示词</p>
                <p className="mt-1 text-[10px] text-[hsl(var(--muted-foreground))]/70">
                  `solution_name/roles/{id}/AGENTS.md.j2`
                </p>
              </div>
            )}
          </div>
        )}

        {kind === "skill" && <SkillDetailBody data={d} />}

        {kind === "resource" && (
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="shrink-0 space-y-3">
              <Field label="资源名称" value={name || ""} />
              <Field label="文件路径" value={filePath ?? ""} />
              {sourceDir && <Field label="来源目录" value={sourceDir} />}
              <Field label="类型" value={rType || ""} />
              {subtype && <Field label="子类型" value={subtype} />}
              {sizeBytes != null && sizeBytes > 0 && (
                <Field label="文件大小" value={formatBytes(sizeBytes)} />
              )}
              {desc && desc !== `${sourceDir}/ 下的文件` && (
                <div>
                  <Label>描述</Label>
                  <p className="mt-1 text-xs leading-relaxed text-[hsl(var(--muted-foreground))]">{desc}</p>
                </div>
              )}
            </div>
            <div className="flex min-h-0 flex-1 flex-col">
              <Label>文件内容</Label>
              {resourceContent != null && resourceContent !== "" ? (
                <>
                  {contentTruncated && (
                    <p className="mt-1 text-[10px] text-[hsl(var(--muted-foreground))]">
                      文件较大，仅展示前 512 KB
                    </p>
                  )}
                  <pre className="mt-1.5 min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap rounded-lg border border-[hsl(var(--border))]/60 bg-[hsl(var(--muted))] p-3 font-mono text-[11px] leading-relaxed text-[hsl(var(--foreground))]">
                    {resourceContent}
                  </pre>
                </>
              ) : (
                <div className="mt-1.5 flex min-h-0 flex-1 flex-col items-center justify-center rounded-lg border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 px-4 text-center">
                  <FileText size={20} className="mb-2 text-[hsl(var(--muted-foreground))]/50" />
                  <p className="text-xs text-[hsl(var(--muted-foreground))]">
                    {contentType === "binary"
                      ? "二进制文件，无法在图谱内预览"
                      : contentType === "unreadable"
                        ? "无法读取文件内容"
                        : "暂无文本内容"}
                  </p>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function Label({ children }: { children: React.ReactNode }) {
  return <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[hsl(var(--muted-foreground))]">{children}</span>
}

function Field({ label, value }: { label: string; value: string }) {
  if (!value) return null
  return (
    <div>
      <Label>{label}</Label>
      <p className="mt-0.5 text-xs font-medium text-[hsl(var(--foreground))]">{value}</p>
    </div>
  )
}

function Badge({ label, value, accent }: { label: string; value: string; accent?: "amber" | "zinc" | "emerald" }) {
  const accentCls = accent === "amber"
    ? "bg-amber-500/10 text-amber-300"
    : accent === "emerald"
      ? "bg-emerald-500/10 text-emerald-300"
      : accent === "zinc"
        ? "bg-zinc-500/10 text-zinc-300"
        : "bg-[hsl(var(--muted))] text-[hsl(var(--foreground))]"
  return (
    <div className={`flex flex-col items-center justify-center rounded-lg px-2 py-1.5 ${accentCls}`}>
      <span className="text-[9px] uppercase tracking-wide opacity-70">{label}</span>
      <span className="text-sm font-bold">{value}</span>
    </div>
  )
}

// ===== Skill Detail Body (rich view for skill kind) =====

const SECTION_LABELS: Record<string, string> = {
  when_to_use: "何时使用",
  workflow: "工作流程",
  principles: "工作原则",
  notices: "注意事项",
  prerequisites: "前置条件",
  outputs: "输出要求",
  verification: "验证方式",
}

// 折叠段：默认展开前两个（何时使用、工作流程），其余收起。
function CollapsibleSection({
  title,
  defaultOpen = false,
  count,
  children,
  icon,
}: {
  title: string
  defaultOpen?: boolean
  count?: number
  children: React.ReactNode
  icon?: React.ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))]/60">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between bg-[hsl(var(--muted))]/40 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--muted))]/70"
      >
        <span className="flex items-center gap-1.5 text-xs font-semibold text-[hsl(var(--foreground))]">
          {icon}
          {title}
          {typeof count === "number" && count > 0 && (
            <span className="ml-1 rounded-full bg-[hsl(var(--background))] px-1.5 py-px text-[9px] font-medium text-[hsl(var(--muted-foreground))]">
              {count}
            </span>
          )}
        </span>
        <ChevronDown
          size={12}
          className={`shrink-0 text-[hsl(var(--muted-foreground))] transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && <div className="px-3 py-2.5">{children}</div>}
    </div>
  )
}

// 简易 Markdown 渲染（标题 / 段落 / 列表 / 行内代码 / 引用）
// 避免引入完整 markdown 库，因为 SKILL.md 段落格式相对固定
function MiniMarkdown({ source }: { source: string }) {
  const lines = source.split("\n")
  const out: React.ReactNode[] = []
  let para: string[] = []
  let listBuf: string[] = []
  let codeBuf: string[] = []
  let inCode = false

  const flushPara = () => {
    if (para.length === 0) return
    out.push(
      <p key={`p-${out.length}`} className="text-xs leading-relaxed text-[hsl(var(--muted-foreground))]">
        {renderInline(para.join(" "))}
      </p>,
    )
    para = []
  }
  const flushList = () => {
    if (listBuf.length === 0) return
    out.push(
      <ul key={`ul-${out.length}`} className="space-y-1">
        {listBuf.map((item, i) => (
          <li key={i} className="flex gap-1.5 text-xs leading-relaxed text-[hsl(var(--muted-foreground))]">
            <span className="mt-1.5 inline-block h-1 w-1 shrink-0 rounded-full bg-[hsl(var(--muted-foreground))]/60" />
            <span>{renderInline(item)}</span>
          </li>
        ))}
      </ul>,
    )
    listBuf = []
  }
  const flushCode = () => {
    if (codeBuf.length === 0) return
    out.push(
      <pre
        key={`pre-${out.length}`}
        className="overflow-x-auto rounded-md bg-[hsl(var(--background))] p-2 text-[10px] leading-relaxed text-[hsl(var(--foreground))]"
      >
        <code>{codeBuf.join("\n")}</code>
      </pre>,
    )
    codeBuf = []
  }

  for (const raw of lines) {
    const line = raw
    if (line.trim().startsWith("```")) {
      flushPara()
      flushList()
      if (inCode) {
        flushCode()
        inCode = false
      } else {
        inCode = true
      }
      continue
    }
    if (inCode) {
      codeBuf.push(line)
      continue
    }
    const t = line.trim()
    if (t.startsWith("### ")) {
      flushPara()
      flushList()
      out.push(
        <h4 key={`h4-${out.length}`} className="text-xs font-semibold text-[hsl(var(--foreground))]">
          {renderInline(t.slice(4))}
        </h4>,
      )
    } else if (t.startsWith("## ")) {
      flushPara()
      flushList()
      out.push(
        <h3 key={`h3-${out.length}`} className="text-sm font-semibold text-[hsl(var(--foreground))]">
          {renderInline(t.slice(3))}
        </h3>,
      )
    } else if (t.startsWith("- ") || t.startsWith("* ")) {
      flushPara()
      listBuf.push(t.slice(2))
    } else if (/^\d+\.\s/.test(t)) {
      flushPara()
      listBuf.push(t.replace(/^\d+\.\s/, ""))
    } else if (t === "") {
      flushPara()
      flushList()
    } else if (t.startsWith("> ")) {
      flushPara()
      flushList()
      out.push(
        <blockquote
          key={`q-${out.length}`}
          className="border-l-2 border-[hsl(var(--border))] pl-2 text-xs italic text-[hsl(var(--muted-foreground))]"
        >
          {renderInline(t.slice(2))}
        </blockquote>,
      )
    } else {
      flushList()
      para.push(t)
    }
  }
  flushPara()
  flushList()
  flushCode()
  return <div className="space-y-2">{out}</div>
}

// 把 `code`、**bold**、_italic_、[[link]] 转成 React 节点
function renderInline(text: string): React.ReactNode {
  const tokens: React.ReactNode[] = []
  let key = 0
  const re = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\[\[[^\]]+\]\])/g
  let last = 0
  let m = re.exec(text)
  while (m !== null) {
    if (m.index > last) tokens.push(text.slice(last, m.index))
    const tok = m[0]
    if (tok.startsWith("`")) {
      tokens.push(
        <code
          key={key++}
          className="rounded bg-[hsl(var(--background))] px-1 py-0.5 font-mono text-[10px] text-[hsl(var(--foreground))]"
        >
          {tok.slice(1, -1)}
        </code>,
      )
    } else if (tok.startsWith("**")) {
      tokens.push(
        <strong key={key++} className="font-semibold text-[hsl(var(--foreground))]">
          {tok.slice(2, -2)}
        </strong>,
      )
    } else if (tok.startsWith("__")) {
      tokens.push(
        <strong key={key++} className="font-semibold text-[hsl(var(--foreground))]">
          {tok.slice(2, -2)}
        </strong>,
      )
    } else if (tok.startsWith("[[")) {
      tokens.push(
        <span
          key={key++}
          className="rounded bg-violet-500/10 px-1 py-0.5 text-[10px] text-violet-300"
          title="技能引用"
        >
          {tok.slice(2, -2)}
        </span>,
      )
    }
    last = m.index + tok.length
    m = re.exec(text)
  }
  if (last < text.length) tokens.push(text.slice(last))
  return tokens
}

// Skill 详情主体：分段、可折叠、自带 mermaid 渲染
function SkillDetailBody({ data }: { data: Record<string, unknown> }) {
  const skill = data as unknown as SkillNodeData
  const sections = skill.sections || {}
  const toolDetails = skill.tool_details || []
  const scripts = skill.scripts || []
  const steps = skill.steps || []
  const skillResources = skill.skill_resources || []
  const sectionEntries = Object.entries(sections).filter(([, v]) => v?.trim())

  return (
    <div className="space-y-3">
      {/* 标题 + 来源 */}
      <div>
        <div className="flex items-center gap-2">
          <h2 className="text-base font-bold text-[hsl(var(--foreground))]">{skill.name}</h2>
          <span
            className={`rounded-md border px-1.5 py-0.5 text-[9px] font-medium ${
              skill.source === "imported"
                ? "border-violet-500/30 bg-violet-500/15 text-violet-300"
                : skill.source === "builtin"
                  ? "border-sky-500/30 bg-sky-500/15 text-sky-300"
                  : "border-zinc-500/30 bg-zinc-500/20 text-zinc-300"
            }`}
          >
            {skill.source_label}
          </span>
        </div>
        {skill.origin_skill_id && (
          <p className="mt-0.5 break-all font-mono text-[10px] text-[hsl(var(--muted-foreground))]/70">
            源 ID：{skill.origin_skill_id}
          </p>
        )}
      </div>

      {/* 描述 + 摘要 */}
      {skill.description && (
        <p className="text-xs leading-relaxed text-[hsl(var(--muted-foreground))]">
          {skill.description}
        </p>
      )}
      {skill.summary && skill.summary !== skill.description && (
        <div className="rounded-md bg-violet-500/5 px-2.5 py-1.5 text-[11px] italic text-violet-200/80">
          {skill.summary}
        </div>
      )}

      {/* 数量徽标 */}
      <div className="grid grid-cols-4 gap-1.5">
        <Badge label="步骤" value={`${skill.step_count || 0}`} accent="amber" />
        <Badge label="工具" value={`${skill.tool_count || 0}`} accent="amber" />
        <Badge label="脚本" value={`${skill.script_count || 0}`} accent="zinc" />
        <Badge label="资源" value={`${skill.resource_count || 0}`} accent="emerald" />
      </div>

      {/* BladeHub 附加：版本号 / allowed-tools / sandbox / 入口文件 */}
      {(skill.latest_version || (skill.allowed_tools && skill.allowed_tools.length > 0) ||
        skill.sandbox_type || skill.has_command_md) && (
        <div className="rounded-md border border-violet-500/20 bg-violet-500/5 p-2 text-[10px]">
          {skill.latest_version && (
            <div className="flex items-center gap-2">
              <span className="text-[hsl(var(--muted-foreground))]">版本</span>
              <span className="font-mono font-semibold text-violet-300">v{skill.latest_version}</span>
              {skill.release_version && skill.release_version !== skill.latest_version && (
                <span className="text-[hsl(var(--muted-foreground))]/60">
                  发布 {skill.release_version}
                </span>
              )}
            </div>
          )}
          {skill.sandbox_type && (
            <div className="mt-1 flex items-center gap-2">
              <span className="text-[hsl(var(--muted-foreground))]">沙盒</span>
              <span className="rounded bg-[hsl(var(--background))] px-1.5 py-px font-mono text-violet-300">
                {skill.sandbox_type}
              </span>
            </div>
          )}
          {skill.allowed_tools && skill.allowed_tools.length > 0 && (
            <div className="mt-1.5">
              <div className="text-[hsl(var(--muted-foreground))]">允许的工具</div>
              <div className="mt-1 flex flex-wrap gap-1">
                {skill.allowed_tools.map((t) => (
                  <span
                    key={t}
                    className="rounded bg-[hsl(var(--background))] px-1.5 py-px font-mono text-violet-300"
                  >
                    {t}
                  </span>
                ))}
              </div>
            </div>
          )}
          {skill.entry_file && skill.entry_file !== "SKILL.md" && (
            <div className="mt-1 flex items-center gap-2 text-[hsl(var(--muted-foreground))]">
              <span>入口</span>
              <span className="font-mono text-violet-300">{skill.entry_file}</span>
            </div>
          )}
        </div>
      )}

      {/* frontmatter 元数据 */}
      {skill.frontmatter_keys && skill.frontmatter_keys.length > 0 && (
        <details className="rounded-md border border-[hsl(var(--border))]/40 bg-[hsl(var(--muted))]/30 px-2.5 py-1.5 text-[10px]">
          <summary className="cursor-pointer text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]">
            元数据 ({skill.frontmatter_keys.length} 个字段)
          </summary>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {skill.frontmatter_keys.map((k) => (
              <span
                key={k}
                className="rounded bg-[hsl(var(--background))] px-1.5 py-0.5 font-mono text-[9px] text-[hsl(var(--muted-foreground))]"
              >
                {k}
              </span>
            ))}
          </div>
        </details>
      )}

      {/* SKILL.md 段落（何时使用 / 工作原则 / 注意事项 等） */}
      {sectionEntries.length > 0 && (
        <div className="space-y-1.5">
          {sectionEntries.map(([key, content], idx) => (
            <CollapsibleSection
              key={key}
              title={SECTION_LABELS[key] || key}
              defaultOpen={key === "when_to_use" || (idx === 0)}
              icon={
                key === "when_to_use" ? (
                  <Sparkles size={11} className="text-amber-400" />
                ) : key === "principles" ? (
                  <ScrollText size={11} className="text-blue-400" />
                ) : key === "notices" ? (
                  <AlertCircle size={11} className="text-orange-400" />
                ) : key === "prerequisites" ? (
                  <ListChecks size={11} className="text-emerald-400" />
                ) : (
                  <ChevronRight size={11} className="text-zinc-400" />
                )
              }
            >
              <MiniMarkdown source={content} />
            </CollapsibleSection>
          ))}
        </div>
      )}

      {/* 工作流程步骤 */}
      {steps.length > 0 && (
        <CollapsibleSection
          title="工作流程"
          defaultOpen={true}
          count={steps.length}
          icon={<ListOrdered size={11} className="text-amber-400" />}
        >
          <ol className="space-y-1.5">
            {steps.map((s) => (
              <li key={s.n} className="flex gap-2 text-xs leading-relaxed">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-amber-500/15 text-[10px] font-semibold text-amber-300">
                  {s.n}
                </span>
                <span className="text-[hsl(var(--muted-foreground))]">{renderInline(s.label)}</span>
              </li>
            ))}
          </ol>
        </CollapsibleSection>
      )}

      {/* Mermaid 流程图 */}
      {skill.mermaid && (
        <CollapsibleSection
          title="流程图"
          defaultOpen={false}
          icon={<GitBranch size={11} className="text-violet-400" />}
        >
          <SolutionMermaidDiagram code={skill.mermaid} className="rounded-md bg-[hsl(var(--background))] p-2" />
          <details className="mt-2">
            <summary className="cursor-pointer text-[10px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]">
              查看原始 Mermaid 代码
            </summary>
            <pre className="mt-1 overflow-x-auto rounded bg-[hsl(var(--background))] p-2 text-[10px] leading-relaxed text-[hsl(var(--foreground))]">
              <code>{skill.mermaid}</code>
            </pre>
          </details>
        </CollapsibleSection>
      )}

      {/* 工具列表（带描述 + 参数）*/}
      {toolDetails.length > 0 && (
        <CollapsibleSection
          title="工具"
          defaultOpen={false}
          count={toolDetails.length}
          icon={<Wrench size={11} className="text-amber-400" />}
        >
          <ul className="space-y-2">
            {toolDetails.map((t) => (
              <li
                key={t.name}
                className="rounded-md border border-amber-500/15 bg-amber-500/5 p-2"
              >
                <div className="flex items-center gap-1.5">
                  <Wrench size={11} className="shrink-0 text-amber-400" />
                  <span className="font-mono text-xs font-semibold text-amber-300">
                    {t.name}
                  </span>
                  {t.name !== t.display_name && t.display_name && (
                    <span className="text-[10px] text-[hsl(var(--muted-foreground))]">
                      ({t.display_name})
                    </span>
                  )}
                </div>
                {t.description && (
                  <p className="mt-1 text-[11px] leading-relaxed text-[hsl(var(--muted-foreground))]">
                    {t.description}
                  </p>
                )}
                {t.params.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1">
                    {t.params.map((p) => (
                      <span
                        key={p}
                        className="rounded bg-[hsl(var(--background))] px-1.5 py-px font-mono text-[9px] text-[hsl(var(--muted-foreground))]"
                      >
                        {p}
                      </span>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </CollapsibleSection>
      )}

      {/* 脚本列表 */}
      {scripts.length > 0 && (
        <CollapsibleSection
          title="脚本"
          defaultOpen={false}
          count={scripts.length}
          icon={<FileCode size={11} className="text-zinc-400" />}
        >
          <ul className="grid grid-cols-1 gap-1">
            {scripts.map((s) => (
              <li
                key={s.name}
                className="flex items-center gap-2 rounded-md border border-zinc-500/15 bg-zinc-500/5 px-2 py-1"
              >
                {s.kind === "shell" ? (
                  <Terminal size={11} className="shrink-0 text-emerald-400" />
                ) : s.kind === "python" ? (
                  <Code2 size={11} className="shrink-0 text-blue-400" />
                ) : (
                  <FileText size={11} className="shrink-0 text-zinc-400" />
                )}
                <span className="font-mono text-[11px] text-[hsl(var(--muted-foreground))]">
                  {s.name}
                </span>
                <span className="ml-auto text-[9px] uppercase tracking-wide text-[hsl(var(--muted-foreground))]/60">
                  {s.kind}
                </span>
              </li>
            ))}
          </ul>
        </CollapsibleSection>
      )}

      {/* 资源列表 */}
      {skillResources.length > 0 && (
        <CollapsibleSection
          title="依赖资源"
          defaultOpen={false}
          count={skillResources.length}
          icon={<Database size={11} className="text-emerald-400" />}
        >
          <ul className="space-y-1.5">
            {skillResources.map((r) => (
              <li
                key={r.id}
                className="flex items-start gap-2 rounded-md border border-emerald-500/15 bg-emerald-500/5 p-2"
              >
                <Database size={11} className="mt-0.5 shrink-0 text-emerald-400" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-medium text-emerald-200">{r.name}</span>
                    <span className="rounded bg-[hsl(var(--background))] px-1.5 py-px text-[9px] uppercase text-[hsl(var(--muted-foreground))]">
                      {r.type}
                    </span>
                    {r.subtype && (
                      <span className="text-[9px] text-[hsl(var(--muted-foreground))]">
                        · {r.subtype}
                      </span>
                    )}
                  </div>
                  {r.description && (
                    <p className="mt-0.5 text-[10px] leading-relaxed text-[hsl(var(--muted-foreground))]">
                      {r.description}
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </CollapsibleSection>
      )}

      {/* BladeHub 特有：版本历史（来自 metadata.json）*/}
      {skill.versions && skill.versions.length > 0 && (
        <CollapsibleSection
          title="版本历史"
          defaultOpen={false}
          count={skill.versions.length}
          icon={<Tag size={11} className="text-violet-400" />}
        >
          <ol className="space-y-1.5">
            {skill.versions.map((v) => (
              <li
                key={v.version}
                className="flex items-center gap-2 rounded-md border border-violet-500/15 bg-violet-500/5 px-2 py-1.5"
              >
                <Tag size={10} className="shrink-0 text-violet-400" />
                <span className="font-mono text-[11px] font-semibold text-violet-300">
                  v{v.version}
                </span>
                {v.created_at && (
                  <span className="ml-auto font-mono text-[10px] text-[hsl(var(--muted-foreground))]/60">
                    {v.created_at.replace("T", " ").replace(/\..*$/, "")}
                  </span>
                )}
              </li>
            ))}
          </ol>
          {skill.has_versions_dir && (
            <p className="mt-2 text-[10px] text-[hsl(var(--muted-foreground))]/60">
              · 旧版本快照保留在 <code className="rounded bg-[hsl(var(--background))] px-1">versions/</code> 目录
            </p>
          )}
        </CollapsibleSection>
      )}

      {/* BladeHub 特有：附加文档 references/ */}
      {skill.references && skill.references.length > 0 && (
        <CollapsibleSection
          title="附加文档"
          defaultOpen={false}
          count={skill.references.length}
          icon={<ScrollText size={11} className="text-sky-400" />}
        >
          <ul className="grid grid-cols-1 gap-1">
            {skill.references.map((r) => (
              <li
                key={r}
                className="flex items-center gap-2 rounded-md border border-sky-500/15 bg-sky-500/5 px-2 py-1"
              >
                <FileText size={10} className="shrink-0 text-sky-400" />
                <span className="font-mono text-[11px] text-[hsl(var(--muted-foreground))]">
                  {r}
                </span>
              </li>
            ))}
          </ul>
        </CollapsibleSection>
      )}

      {/* BladeHub 特有：数据文件 data/ */}
      {skill.data_files && skill.data_files.length > 0 && (
        <CollapsibleSection
          title="数据文件"
          defaultOpen={false}
          count={skill.data_files.length}
          icon={<Database size={11} className="text-sky-400" />}
        >
          <ul className="grid grid-cols-1 gap-1">
            {skill.data_files.slice(0, 30).map((d) => (
              <li
                key={d}
                className="flex items-center gap-2 rounded-md border border-sky-500/15 bg-sky-500/5 px-2 py-1"
              >
                <Database size={10} className="shrink-0 text-sky-400" />
                <span className="font-mono text-[11px] text-[hsl(var(--muted-foreground))]">
                  {d}
                </span>
              </li>
            ))}
            {skill.data_files.length > 30 && (
              <li className="px-2 py-1 text-[10px] text-[hsl(var(--muted-foreground))]/60">
                …还有 {skill.data_files.length - 30} 个文件未显示
              </li>
            )}
          </ul>
        </CollapsibleSection>
      )}
    </div>
  )
}

// ===== Custom Node Components =====

type SolutionNodeData = {
  name: string
  description: string
  roleHandles?: Array<{ roleId: string; topPercent: number }>
  onMeasured?: (id: string, size: MeasuredSize) => void
}

function SolutionNode({ id, data }: NodeProps<Node<SolutionNodeData>>) {
  const ref = useNodeMeasurement<HTMLDivElement>(id, data.onMeasured)
  const roleHandles = data.roleHandles ?? []
  const handleClass =
    "!pointer-events-none !h-2 !w-2 !min-h-0 !min-w-0 !border-0 !bg-transparent !opacity-0"
  const t = GRAPH_SOLUTION_THEME

  return (
    <div
      ref={ref}
      className="relative rounded-xl px-5 py-4 shadow-xl"
      style={{
        width: NODE_WIDTH,
        border: `2px solid ${hexAlpha(t.accent, 0.45)}`,
        background: `linear-gradient(to bottom right, ${t.soft}, ${hexAlpha(t.accent, 0.22)})`,
      }}
    >
      {roleHandles.length > 0 ? (
        roleHandles.map((handle) => (
          <Handle
            key={handle.roleId}
            id={`to-${handle.roleId}`}
            type="source"
            position={Position.Right}
            style={{ top: `${handle.topPercent}%` }}
            className={handleClass}
          />
        ))
      ) : (
        <GraphHandles showTarget={false} />
      )}
      <div className="flex items-center gap-3">
        <div
          className="flex h-10 w-10 items-center justify-center rounded-xl shadow-sm"
          style={{ backgroundColor: hexAlpha(t.accent, 0.22), color: t.muted }}
        >
          <Share2 size={20} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-base font-bold text-[hsl(var(--foreground))]">{data.name}</div>
          {data.description && (
            <div className="mt-0.5 line-clamp-2 text-[10px] leading-relaxed text-[hsl(var(--muted-foreground))]">
              {data.description}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function RoleNode({ id, data }: NodeProps<Node<{
  name: string
  description: string
  has_prompt: boolean
  local_skills: string[]
  imported_skills: string[]
  onMeasured?: (id: string, size: MeasuredSize) => void
}>>) {
  const skillCount = (data.local_skills?.length || 0) + (data.imported_skills?.length || 0)
  const ref = useNodeMeasurement<HTMLDivElement>(id, data.onMeasured)
  const t = GRAPH_ROLE_THEME

  return (
    <div
      ref={ref}
      className="group relative cursor-pointer rounded-xl px-4 py-3.5 shadow-md transition-all hover:shadow-lg"
      style={{
        width: NODE_WIDTH,
        backgroundColor: t.soft,
        border: `1px solid ${hexAlpha(t.accent, 0.42)}`,
      }}
    >
      <GraphHandles />
      <div className="flex items-start gap-3">
        <div
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
          style={{ backgroundColor: hexAlpha(t.accent, 0.18), color: t.muted }}
        >
          <User size={16} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-semibold text-[hsl(var(--foreground))]">{data.name}</span>
            {data.has_prompt ? (
              <span
                className="shrink-0 rounded-full px-1.5 py-0.5 text-[8px] font-medium"
                style={{
                  backgroundColor: hexAlpha(t.accent, 0.15),
                  color: t.muted,
                }}
              >
                <CheckCircle2 size={8} className="inline-block -mt-0.5 mr-0.5" />
                已配置
              </span>
            ) : (
              <span
                className="shrink-0 rounded-full px-1.5 py-0.5 text-[8px] font-medium"
                style={{
                  backgroundColor: hexAlpha(GRAPH_SKILL_THEME.accent, 0.15),
                  color: GRAPH_SKILL_THEME.muted,
                }}
              >
                <AlertCircle size={8} className="inline-block -mt-0.5 mr-0.5" />
                未配置
              </span>
            )}
          </div>
          {data.description && (
            <div className="mt-1 line-clamp-2 text-[10px] leading-relaxed text-[hsl(var(--muted-foreground))]">
              {data.description}
            </div>
          )}
          <div className="mt-2 flex items-center gap-2 text-[9px] text-[hsl(var(--muted-foreground))]">
            <span className="flex items-center gap-1">
              <BookOpen size={9} />
              {skillCount} 个技能
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}

function SkillNode({ id, data }: NodeProps<Node<SkillNodeData & { onMeasured?: (id: string, size: MeasuredSize) => void }>>) {
  const toolCount = data.tool_count || 0
  const scriptCount = data.script_count || 0
  const resourceCount = data.resource_count || 0
  const stepCount = data.step_count || 0
  const ref = useNodeMeasurement<HTMLDivElement>(id, data.onMeasured)

  // 来源徽标样式（用 source 区分：imported / builtin / local）
  const sourceStyle: Record<string, { label: string; border: string; bg: string; color: string }> = {
    imported: {
      label: "BladeHub",
      border: hexAlpha(GRAPH_SKILL_THEME.accent, 0.35),
      bg: hexAlpha(GRAPH_SKILL_THEME.accent, 0.12),
      color: GRAPH_SKILL_THEME.muted,
    },
    builtin: {
      label: "内置",
      border: hexAlpha(GRAPH_ROLE_THEME.accent, 0.35),
      bg: hexAlpha(GRAPH_ROLE_THEME.accent, 0.12),
      color: GRAPH_ROLE_THEME.muted,
    },
    local: {
      label: "工作区",
      border: hexAlpha(GRAPH_ROLE_THEME.accent, 0.35),
      bg: hexAlpha(GRAPH_ROLE_THEME.accent, 0.12),
      color: GRAPH_ROLE_THEME.muted,
    },
  }
  const src = sourceStyle[data.source] || sourceStyle.local
  const t = GRAPH_SKILL_THEME

  return (
    <div
      ref={ref}
      className="group relative cursor-pointer rounded-xl px-3.5 py-3 shadow-md transition-all hover:-translate-y-0.5 hover:shadow-xl"
      style={{
        width: NODE_WIDTH,
        ...columnCardStyle(t.soft, t.accent),
      }}
    >
      <GraphHandles showSource={false} />
      {/* 第 1 行：图标 + 名称 + 来源徽标 */}
      <div className="flex items-start gap-2.5">
        <div
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
          style={{ backgroundColor: hexAlpha(t.accent, 0.18), color: t.muted }}
        >
          <BookOpen size={16} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-semibold text-[hsl(var(--foreground))]">
              {data.name}
            </span>
          </div>
          <div className="mt-1 flex items-center gap-1">
            <span
              className="inline-flex items-center gap-1 rounded-md border px-1.5 py-px text-[9px] font-medium"
              style={{ borderColor: src.border, backgroundColor: src.bg, color: src.color }}
              title={src.label}
            >
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-current opacity-70" />
              {src.label}
            </span>
          </div>
        </div>
      </div>

      {/* 第 2 行：描述 2 行截断（无 description 时降级到 summary，再无显示占位）*/}
      <div className="mt-2 line-clamp-2 min-h-[28px] text-[10px] leading-relaxed text-[hsl(var(--muted-foreground))]">
        {data.description || data.summary || "暂无描述"}
      </div>

      {/* 第 3 行：数量徽标（0 时隐藏，最多 6 个）*/}
      {(stepCount > 0 || toolCount > 0 || scriptCount > 0 || resourceCount > 0 ||
        (data.reference_count || 0) > 0 || (data.data_file_count || 0) > 0) && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[9px]">
          {stepCount > 0 && (
            <span
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5"
              style={{ backgroundColor: hexAlpha(t.accent, 0.12), color: t.muted }}
            >
              <ListOrdered size={9} />
              {stepCount} 步
            </span>
          )}
          {toolCount > 0 && (
            <span
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5"
              style={{ backgroundColor: hexAlpha(t.accent, 0.12), color: t.muted }}
            >
              <Wrench size={9} />
              {toolCount} 工具
            </span>
          )}
          {scriptCount > 0 && (
            <span
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5"
              style={{
                backgroundColor: hexAlpha(GRAPH_SOLUTION_THEME.accent, 0.12),
                color: GRAPH_SOLUTION_THEME.muted,
              }}
            >
              <FileCode size={9} />
              {scriptCount} 脚本
            </span>
          )}
          {resourceCount > 0 && (
            <span
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5"
              style={{
                backgroundColor: hexAlpha(GRAPH_ROLE_THEME.accent, 0.15),
                color: GRAPH_ROLE_THEME.muted,
              }}
            >
              <Database size={9} />
              {resourceCount} 资源
            </span>
          )}
          {(data.reference_count || 0) > 0 && (
            <span
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5"
              style={{
                backgroundColor: hexAlpha(GRAPH_ROLE_THEME.accent, 0.12),
                color: GRAPH_ROLE_THEME.muted,
              }}
            >
              <ScrollText size={9} />
              {data.reference_count} 文档
            </span>
          )}
          {(data.data_file_count || 0) > 0 && (
            <span
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5"
              style={{
                backgroundColor: hexAlpha(GRAPH_ROLE_THEME.accent, 0.12),
                color: GRAPH_ROLE_THEME.muted,
              }}
            >
              <Database size={9} />
              {data.data_file_count} 数据
            </span>
          )}
        </div>
      )}

      {/* 第 4 行：版本号（仅 BladeHub 导入且有版本时）*/}
      {data.latest_version && (
        <div
          className="mt-1.5 inline-flex items-center gap-1 text-[9px]"
          style={{ color: hexAlpha(GRAPH_SKILL_THEME.muted, 0.85) }}
        >
          <Tag size={9} />
          v{data.latest_version}
          {data.version_count > 1 && (
            <span className="text-[8px] text-[hsl(var(--muted-foreground))]/60">
              · 共 {data.version_count} 个版本
            </span>
          )}
        </div>
      )}

    </div>
  )
}

const resourceIcons: Record<string, typeof Wrench> = {
  tool: Wrench,
  data: Database,
  knowledge: BookOpen,
  agent: Bot,
  datasource: Database,
  references: FileText,
  reference: FileText,
  resource: Database,
}
const resourceLabels: Record<string, string> = {
  tool: "工具",
  data: "data",
  resource: "resource",
  references: "references",
  knowledge: "知识库",
  agent: "智能体",
  datasource: "数据源",
  reference: "引用",
}

function ResourceNode({ id, data }: NodeProps<Node<{
  name: string
  type: string
  subtype?: string
  description: string
  file_path?: string
  source_dir?: string
  onMeasured?: (id: string, size: MeasuredSize) => void
}>>) {
  const Icon = resourceIcons[data.type] || resourceIcons[data.source_dir || ""] || Database
  const label = resourceLabels[data.type] || data.source_dir || data.type || "资源"
  const ref = useNodeMeasurement<HTMLDivElement>(id, data.onMeasured)
  const t = GRAPH_RESOURCE_THEME
  const displayName = data.name || data.file_path?.split("/").pop() || "未命名资源"

  return (
    <div
      ref={ref}
      className="group cursor-pointer rounded-xl px-4 py-3.5 shadow-md transition-all hover:shadow-lg"
      style={{
        width: NODE_WIDTH,
        backgroundColor: t.soft,
        border: `1px solid ${hexAlpha(t.accent, 0.42)}`,
      }}
    >
      <div className="flex items-start gap-3">
        <div
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
          style={{ backgroundColor: hexAlpha(t.accent, 0.18), color: t.muted }}
        >
          <Icon size={16} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-semibold text-[hsl(var(--foreground))]">{displayName}</span>
            <span
              className="shrink-0 rounded-full px-1.5 py-0.5 text-[8px] font-medium"
              style={{
                backgroundColor: hexAlpha(t.accent, 0.15),
                color: t.muted,
              }}
            >{label}</span>
          </div>
          {data.file_path && (
            <div className="mt-1 truncate font-mono text-[9px] text-[hsl(var(--muted-foreground))]">
              {data.file_path}
            </div>
          )}
          {data.description && (
            <div className="mt-1 line-clamp-2 text-[10px] leading-relaxed text-[hsl(var(--muted-foreground))]">
              {data.description}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// ===== Main FlowView =====

type FlowViewProps = {
  sessionId: string
  onSelectResource?: (resource: { id: string; name: string; type: string }) => void
}

export function SolutionFlowView({ sessionId }: FlowViewProps) {
  const { data, isLoading, error } = useRelationshipGraph(sessionId)
  const [detailItem, setDetailItem] = useState<DetailItem | null>(null)
  const closeDetail = useCallback(() => setDetailItem(null), [])

  // 列布局常量（同时被 buildNodesAndEdges 和 ColumnHeaders 使用，保持对齐）
  const CARD_W = NODE_WIDTH
  const COL_HGAP = 80
  const COL_START_X = 40

  // Measured sizes from each node's ResizeObserver. Populated after first paint, then
  // drives the per-row Y coordinates so long descriptions / extra stat chips never
  // overlap the next card down.
  const [measured, setMeasured] = useState<MeasuredMap>({})
  const reportMeasuredRef = useRef<(id: string, size: MeasuredSize) => void>(() => {})
  useEffect(() => {
    reportMeasuredRef.current = (id, size) => {
      setMeasured((prev) => {
        const existing = prev[id]
        if (existing && existing.width === size.width && existing.height === size.height) {
          return prev
        }
        return { ...prev, [id]: size }
      })
    }
  })

  const [viewportH, setViewportH] = useState<number | undefined>(undefined)
  const graphContainerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = graphContainerRef.current
    if (!el) return
    const update = () => {
      const h = el.clientHeight
      if (h > 0) setViewportH(h)
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const { nodes, edges } = useMemo(() => {
    if (!data) return { nodes: [], edges: [] }
    return buildNodesAndEdges(
      data,
      measured,
      (id, size) => reportMeasuredRef.current(id, size),
      {
        cardW: CARD_W,
        hGap: COL_HGAP,
        startX: COL_START_X,
      },
      viewportH,
    )
  }, [data, measured, viewportH, CARD_W])

  // Esc 键关闭详情面板
  useEffect(() => {
    if (!detailItem) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        closeDetail()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [detailItem, closeDetail])

  const nodeTypes = useMemo(() => ({
    solutionNode: SolutionNode as React.ComponentType<NodeProps>,
    roleNode: RoleNode as React.ComponentType<NodeProps>,
    skillNode: SkillNode as React.ComponentType<NodeProps>,
    resourceNode: ResourceNode as React.ComponentType<NodeProps>,
  }), [])

  const handleNodeClick = (_event: React.MouseEvent, node: Node) => {
    const kind = (node.data as Record<string, unknown>).kind as DetailItem["kind"]
    setDetailItem({ kind, data: node.data as Record<string, unknown> })
  }

  const handlePaneClick = () => {
    setDetailItem(null)
  }

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-[hsl(var(--muted-foreground))]">
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-red-500/15">
          <AlertCircle size={18} className="text-red-400" />
        </div>
        <div>
          <p className="text-sm font-medium text-[hsl(var(--foreground))]">加载关系图谱失败</p>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            {error instanceof Error ? error.message : "请检查会话是否包含 solution_name/"}
          </p>
        </div>
      </div>
    )
  }

  if (!data || (!data.roles?.length && !data.skills?.length)) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]">
          <Share2 size={18} />
        </div>
        <div>
          <p className="text-sm font-medium text-[hsl(var(--foreground))]">暂无关系图谱数据</p>
          <p className="mt-1 max-w-xs text-xs text-[hsl(var(--muted-foreground))]">
            请先在对话中配置 Solution，系统会自动生成关系图谱
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="relative h-full min-h-0 overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-white">
      <ReactFlowProvider>
        <div ref={graphContainerRef} className="relative h-full w-full">
          <FlowCanvas
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            measured={measured}
            onNodeClick={handleNodeClick}
            onPaneClick={handlePaneClick}
          />

          {/* Legend */}
          <div className="pointer-events-none absolute left-3 top-3 z-10 min-w-[220px] rounded-lg border border-[hsl(var(--border))]/60 bg-[hsl(var(--background))]/90 px-4 py-2.5 text-[10px] leading-relaxed text-[hsl(var(--muted-foreground))] shadow-sm backdrop-blur-sm">
            <div className="mb-1.5 text-[9px] font-semibold uppercase tracking-[0.12em] text-[hsl(var(--foreground))]/60">图例</div>
            <div className="flex flex-col gap-1">
              <LegendItem color={GRAPH_SOLUTION_THEME.accent} label="Solution" />
              <LegendItem color={GRAPH_ROLE_THEME.accent} label="角色" />
              <LegendItem color={GRAPH_SKILL_THEME.accent} label="技能" />
              <LegendItem color={GRAPH_RESOURCE_THEME.accent} label="资源" />
            </div>
            {(data?.roles?.length ?? 0) > 0 && (
              <div className="mt-2 flex flex-col gap-1 border-t border-[hsl(var(--border))]/40 pt-1.5">
                {(data?.roles ?? []).map((role, idx) => (
                  <LegendEdge
                    key={role.id}
                    color={roleEdgeColor(idx)}
                    label={role.name || role.id}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Detail Panel */}
          <DetailPanel item={detailItem} onClose={() => setDetailItem(null)} />

          {/* Click hint */}
          {!detailItem && (
            <div className="pointer-events-none absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full border border-[hsl(var(--border))]/50 bg-[hsl(var(--background))]/80 px-3 py-1 text-[9px] text-[hsl(var(--muted-foreground))]/70 shadow-sm backdrop-blur-sm">
              点击卡片查看详情 · 按 <kbd className="rounded bg-[hsl(var(--muted))] px-1 font-mono text-[9px]">Esc</kbd> 关闭
            </div>
          )}
        </div>
      </ReactFlowProvider>
    </div>
  )
}

// Inner component that mounts inside ReactFlowProvider. 使用 ResizeObserver
// 直接监听容器 DOM，按节点实测宽高和当前位置算出能装下整图的 viewport。
// 用 debounce 防止节点高度逐个上报时反复触发 fit 动画叠加造成抖動。
function FlowCanvas({
  nodes,
  edges,
  nodeTypes,
  edgeTypes: flowEdgeTypes,
  measured,
  onNodeClick,
  onPaneClick,
}: {
  nodes: Node[]
  edges: Edge[]
  nodeTypes: Record<string, React.ComponentType<NodeProps>>
  edgeTypes: typeof edgeTypes
  measured: MeasuredMap
  onNodeClick: (event: React.MouseEvent, node: Node) => void
  onPaneClick: () => void
}) {
  const { setViewport } = useReactFlow()
  const containerRef = useRef<HTMLDivElement>(null)
  const lastFitKeyRef = useRef<string>("")

  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const fit = () => {
      const rect = el.getBoundingClientRect()
      const w = Math.round(rect.width)
      const h = Math.round(rect.height)
      if (w <= 0 || h <= 0 || nodes.length === 0) return

      const minX = Math.min(...nodes.map((n) => n.position.x))
      const maxX = Math.max(
        ...nodes.map((n) => n.position.x + (measured[n.id]?.width ?? NODE_WIDTH)),
      )
      const minY = Math.min(...nodes.map((n) => n.position.y))
      const maxY = Math.max(
        ...nodes.map((n) => n.position.y + (measured[n.id]?.height ?? DEFAULT_NODE_HEIGHT)),
      )
      const graphW = maxX - minX
      const graphH = maxY - minY
      if (graphW <= 0 || graphH <= 0) return

      const PADDING = 60
      const horizontalZoom = (w - PADDING * 2) / graphW
      const verticalZoom = (h - PADDING * 2) / graphH
      const zoom = Math.min(1, horizontalZoom, verticalZoom)
      const finalZoom = Math.max(0.1, zoom)

      const x = (w - graphW * finalZoom) / 2 - minX * finalZoom
      const y = (h - graphH * finalZoom) / 2 - minY * finalZoom

      // key 同时包含布局位置：节点高度一个个上报时位置会变，等位置稳定再 fit
      const positionsKey = nodes
        .map((n) => `${n.position.x.toFixed(0)},${n.position.y.toFixed(0)}`)
        .join("|")
      const key = `${finalZoom.toFixed(3)}::${w}x${h}::${positionsKey}`
      if (lastFitKeyRef.current === key) return
      lastFitKeyRef.current = key

      setViewport({ x, y, zoom: finalZoom }, { duration: 300 })
    }

    // debounce：等测量稳定后再 fit，避免节点高度逐个上报时反复 fit 造成抖动
    let timer: ReturnType<typeof setTimeout> | undefined
    const debouncedFit = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(fit, 120)
    }

    // 首帧后立即 fit（不 debounce），保证进入 TAB 立刻有一次 fit
    const initialTimer = setTimeout(fit, 50)
    // 后续测量变化 / 容器 resize 都走 debounced
    const ro = new ResizeObserver(debouncedFit)
    ro.observe(el)

    return () => {
      clearTimeout(initialTimer)
      if (timer) clearTimeout(timer)
      ro.disconnect()
    }
  }, [nodes, measured, setViewport])

  return (
    <div ref={containerRef} className="h-full w-full">
      <ReactFlow
        className="h-full w-full"
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={flowEdgeTypes}
        maxZoom={1.5}
        minZoom={0.05}
        nodesDraggable={false}
        nodesConnectable={false}
        zoomOnScroll
        panOnDrag
        onNodeClick={onNodeClick}
        onPaneClick={onPaneClick}
        proOptions={{ hideAttribution: true }}
      >
      <Background variant={BackgroundVariant.Dots} gap={24} size={1} color="hsl(var(--border) / 0.6)" />
      <style>{`
        .react-flow__node {
          transition: transform 420ms cubic-bezier(0.16, 1, 0.3, 1);
          will-change: transform;
        }
        .react-flow__node:hover {
          transition: transform 180ms cubic-bezier(0.16, 1, 0.3, 1);
        }
        .react-flow__edges {
          z-index: 2;
        }
        .react-flow__edge-path {
          stroke-linecap: round;
          fill: none;
        }
      `}</style>
    </ReactFlow>
    </div>
  )
}

function LegendItem({ color, label }: { color: string; label: string }) {
  const isHex = color.startsWith("#")
  return (
    <span className="inline-flex items-center gap-1.5">
      <span
        className={isHex ? "inline-block h-2.5 w-2.5 rounded-full" : `inline-block h-2.5 w-2.5 rounded-full ${color}`}
        style={isHex ? { backgroundColor: color } : undefined}
      />
      {label}
    </span>
  )
}

function LegendEdge({ color, label, dashed }: { color: string; label: string; dashed?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <svg width="16" height="4" viewBox="0 0 16 4" className="shrink-0" aria-hidden="true">
        <line
          x1="0" y1="2" x2="16" y2="2"
          stroke={color}
          strokeWidth="2"
          strokeDasharray={dashed ? "4 2" : undefined}
        />
      </svg>
      {label}
    </span>
  )
}
