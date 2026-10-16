import { apiFetch } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { useEffect, useRef, useCallback } from "react"
import {
  BaseEdge,
  type Edge,
  type EdgeProps,
  Handle,
  type Node,
  Position,
  getBezierPath,
} from "@xyflow/react"
import { queryKeys } from "@/lib/query-keys"

export type MeasuredSize = { width: number; height: number }
export type MeasuredMap = Record<string, MeasuredSize>


export interface SolutionInfo {
  id: string
  name: string
  description: string
}

export interface RoleInfo {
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

export interface SkillInfo {
  id: string
  name: string
  description: string
  summary: string
  step_count: number
  tools: string[]
}

export interface ResourceInfo {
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

export interface ToolDetail {
  name: string
  display_name: string
  description: string
  params: string[]
}

export interface ScriptInfo {
  name: string
  kind: "shell" | "python" | "other"
}

export interface StepInfo {
  n: number
  label: string
}

export interface SkillResourceInfo {
  id: string
  name: string
  type: string
  subtype: string
  description: string
}

export interface SkillNodeData {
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

  tools: string[]
  tool_details: ToolDetail[]
  scripts: ScriptInfo[]
  skill_resources: SkillResourceInfo[]
  steps: StepInfo[]
  mermaid: string | null
  sections: Record<string, string>
  frontmatter_keys: string[]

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

export interface RelationshipInfo {
  source_type: string
  source_id: string
  target_type: string
  target_id: string
  relation: string
  implicit?: boolean
}

export interface GraphData {
  solution: SolutionInfo
  roles: RoleInfo[]
  skills: SkillInfo[]
  resources: ResourceInfo[]
  relationships: RelationshipInfo[]
}


export function useRelationshipGraph(sessionId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.solutionEditor.relationshipGraph(sessionId),
    queryFn: async () => {
      if (!sessionId) return null
      return apiFetch<GraphData>(
        `/api/sessions/${encodeURIComponent(sessionId)}/solution-relationship-graph`,
      )
    },
    enabled: !!sessionId,
  })
}


export const NODE_WIDTH = 260
export const _COL_GAP = 80
export const _ROW_GAP = 40
export const DEFAULT_NODE_HEIGHT = 110
export const EDGE_STROKE_WIDTH = 1.75

export type GraphPalette = {
  soft: string
  accent: string
  muted: string
}

export const GRAPH_SOLUTION_THEME: GraphPalette = {
  soft: "#F7DDDE",
  accent: "#E7979C",
  muted: "#C97B80",
}

export const GRAPH_ROLE_THEME: GraphPalette = {
  soft: "#D4F2F4",
  accent: "#34BDC4",
  muted: "#2A9FA5",
}

export const GRAPH_SKILL_THEME: GraphPalette = {
  soft: "#FFEEDE",
  accent: "#FF7200",
  muted: "#E56500",
}

export const GRAPH_RESOURCE_THEME: GraphPalette = {
  soft: "#F3E8F7",
  accent: "#BA8AD4",
  muted: "#9A6BB8",
}

export function hexAlpha(hex: string, alpha: number): string {
  const h = hex.replace("#", "")
  const r = Number.parseInt(h.slice(0, 2), 16)
  const g = Number.parseInt(h.slice(2, 4), 16)
  const b = Number.parseInt(h.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

export function columnCardStyle(soft: string, accent: string, borderAlpha = 0.42) {
  return {
    border: `1px solid ${hexAlpha(accent, borderAlpha)}`,
    background: `linear-gradient(to bottom right, ${soft}, ${hexAlpha(accent, 0.2)})`,
  } as const
}

export const ROLE_EDGE_PALETTE = [
  "#72C8E0",
  "#BCA8EE",
  "#82DCA8",
  "#F5B07A",
  "#62D8D8",
  "#EEA8C0",
  "#92B8F5",
  "#ECC878",
  "#72DCC4",
  "#C8AAEE",
] as const

export function roleEdgeColor(roleIndex: number): string {
  return ROLE_EDGE_PALETTE[roleIndex % ROLE_EDGE_PALETTE.length]
}

export type RoleBezierEdgeData = {
  curvature?: number
}

export function shiftAlongLine(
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

export function RoleBezierEdge({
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

export const edgeTypes = {
  roleBezier: RoleBezierEdge,
}

export function GraphHandles({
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

export function nodeDimensions(id: string, measured: MeasuredMap) {
  return {
    width: measured[id]?.width ?? NODE_WIDTH,
    height: measured[id]?.height ?? DEFAULT_NODE_HEIGHT,
  }
}

export function useNodeMeasurement<E extends HTMLElement>(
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

export function buildNodesAndEdges(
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
  const roleGap = 54
  const skillGap = 56
  const resourceGap = 48
  const minTop = 28

  const colX = [
    startX,
    startX + cardW + hGap,
    startX + cardW + hGap + cardW + hGap,
    startX + cardW + hGap + cardW + hGap + cardW + hGap,
  ]

  function columnContentHeight(ids: string[], gap: number): number {
    if (ids.length === 0) return 0
    const heights = ids.map((id) => measuredHeight(id, DEFAULT_NODE_HEIGHT))
    return heights.reduce((a, b) => a + b, 0) + gap * (ids.length - 1)
  }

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

  nodes.push({
    id: solutionNodeId,
    type: "solutionNode",
    position: { x: colX[0], y: solutionStartY },
    data: { kind: "solution", roleHandles, ...solution, onMeasured: reportMeasured },
    ...nodeDimensions(solutionNodeId, measured),
    draggable: false,
    selectable: false,
  })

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
