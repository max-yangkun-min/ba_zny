import { apiFetch, skillDisplayName, type ResourceBase } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { ArrowUpRight, BookOpen, Database, Loader2, Settings, Wrench } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { SkillVisualization } from "../editor/SkillVisualization"
import {
  ReactFlowProvider,
  Background,
  BackgroundVariant,
  type Edge,
  type Node,
  type NodeProps,
  type NodeMouseHandler,
  ReactFlow,
  useReactFlow,
  type NodeTypes,
  type XYPosition,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { queryKeys } from "@/lib/query-keys"

type SkillInfoResourceItem = {
  id?: string | number
  name?: string
  description?: string
  type?: string
  subtype?: string
  driver?: string
  base_url?: string
  kg_name?: string
  provider_type?: string
  config?: Record<string, unknown>
  tags?: string[] | string
  [key: string]: unknown
}

type SkillInfoResponse = {
  skill_id?: string | null
  display_name?: string | null
  description?: string | null
  skill_md?: string
  resources?: {
    datasource?: SkillInfoResourceItem[]
    knowledge?: SkillInfoResourceItem[]
    tools?: SkillInfoResourceItem[]
    agent?: SkillInfoResourceItem[]
    [key: string]: SkillInfoResourceItem[] | undefined
  }
}

type ResourceCategory = "datasource" | "knowledge" | "tools" | "agent" | "env"
type NormalizedResourceType = "data" | "knowledge" | "tools" | "agent" | "env"

type FlowViewProps = {
  sessionId: string
  onSelectResource: (resource: ResourceBase) => void
}

type SkillNodeData = {
  kind: "skill"
  title: string
  sessionId: string
}

type ResourceNodeData = {
  kind: "resource"
  category: ResourceCategory
  type: NormalizedResourceType
  categoryLabel: string
  name: string
  summary: string[]
  resource: SkillInfoResourceItem
}

type NormalizedFlowResource = ResourceBase & {
  type: NormalizedResourceType
  subtype?: string
  driver?: string
  base_url?: string
  kg_name?: string
  provider_type?: string
  config?: Record<string, unknown>
}

type SkillNode = Node<SkillNodeData, "skill">
type ResourceNode = Node<ResourceNodeData, "resource">
type FlowNode = SkillNode | ResourceNode

const EDGE_COLOR = "hsl(var(--ring))"

const resourceMeta: Record<
  ResourceCategory,
  {
    type: NormalizedResourceType
    label: string
    icon: typeof Wrench
    color: {
      border: string
      glow: string
      badge: string
      badgeText: string
    }
  }
> = {
  datasource: {
    type: "data",
    label: "数据源",
    icon: Database,
    color: {
      border: "border-blue-400/70",
      glow: "bg-blue-500/12",
      badge: "bg-blue-500/20",
      badgeText: "text-blue-300",
    },
  },
  knowledge: {
    type: "knowledge",
    label: "知识库",
    icon: BookOpen,
    color: {
      border: "border-emerald-400/70",
      glow: "bg-emerald-500/12",
      badge: "bg-emerald-500/20",
      badgeText: "text-emerald-300",
    },
  },
  tools: {
    type: "tools",
    label: "工具",
    icon: Wrench,
    color: {
      border: "border-orange-400/70",
      glow: "bg-orange-500/12",
      badge: "bg-orange-500/20",
      badgeText: "text-orange-300",
    },
  },
  agent: {
    type: "agent",
    label: "智能体",
    icon: ArrowUpRight,
    color: {
      border: "border-violet-400/70",
      glow: "bg-violet-500/12",
      badge: "bg-violet-500/20",
      badgeText: "text-violet-300",
    },
  },
  env: {
    type: "env",
    label: "环境变量",
    icon: Settings,
    color: {
      border: "border-amber-400/70",
      glow: "bg-amber-500/12",
      badge: "bg-amber-500/20",
      badgeText: "text-amber-300",
    },
  },
}

type DraggedResourcePayload = {
  name?: unknown
  type?: unknown
  category?: unknown
  description?: unknown
  labels?: unknown
  [key: string]: unknown
}

export function FlowView({ sessionId, onSelectResource }: FlowViewProps) {
  const { data: skillInfo, isLoading, error } = useQuery({
    queryKey: queryKeys.sessions.skillInfo(sessionId),
    queryFn: async () => {
      const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/skill-info`)
      return response as SkillInfoResponse
    },
    enabled: !!sessionId,
  })

  const resources = useMemo(() => {
    const source = skillInfo?.resources ?? {}

    return [
      {
        key: "datasource" as const,
        label: resourceMeta.datasource.label,
        type: resourceMeta.datasource.type,
        resources: Array.isArray(source.datasource) ? source.datasource : [],
      },
      {
        key: "knowledge" as const,
        label: resourceMeta.knowledge.label,
        type: resourceMeta.knowledge.type,
        resources: Array.isArray(source.knowledge) ? source.knowledge : [],
      },
      {
        key: "tools" as const,
        label: resourceMeta.tools.label,
        type: resourceMeta.tools.type,
        resources: Array.isArray(source.tools) ? source.tools : [],
      },
      {
        key: "agent" as const,
        label: resourceMeta.agent.label,
        type: resourceMeta.agent.type,
        resources: Array.isArray(source.agent) ? source.agent : [],
      },
    ].flatMap((group) =>
      group.resources.map((resource, index) => ({
        category: group.key,
        type: group.type,
        categoryLabel: group.label,
        resource,
        resourceIndex: index,
      })),
    )
  }, [skillInfo])

  const nodesFromResources: FlowNode[] = useMemo(() => {
    const centerNode: SkillNode = {
      id: "skill-node",
      type: "skill",
      data: {
        kind: "skill",
        title:
          skillDisplayName({
            skill_id: skillInfo?.skill_id,
            display_name: skillInfo?.display_name,
          }) || "未命名技能",
        sessionId,
      },
      position: { x: 0, y: 0 },
      draggable: false,
      selectable: false,
    }

    if (resources.length === 0) {
      return [centerNode]
    }

    const ringRadius = Math.min(280, 170 + resources.length * 26)

    return [
      centerNode,
      ...resources.map((item, index) => {
        const angle = (2 * Math.PI * index) / resources.length - Math.PI / 2
        const offset: XYPosition = {
          x: Math.cos(angle) * ringRadius,
          y: Math.sin(angle) * ringRadius,
        }

        const summary = getResourceSummary(item.resource, item.categoryLabel)
        const resourceNode: ResourceNode = {
          id: `resource-${item.category}-${item.resourceIndex}`,
          type: "resource",
          data: {
            kind: "resource",
            category: item.category,
            type: item.type,
            categoryLabel: item.categoryLabel,
            name: item.resource.name || String(item.resource.id || `${item.category}资源`),
            summary,
            resource: item.resource,
          },
          position: offset,
          draggable: false,
          selectable: false,
        } satisfies ResourceNode

        return resourceNode
      }),
    ]
  }, [skillInfo?.display_name, skillInfo?.skill_id, resources, sessionId])

  const edgesFromResources: Edge[] = useMemo(
    () =>
      resources.map((resource, index) => ({
        id: `edge-${resource.category}-${index}`,
        source: "skill-node",
        target: `resource-${resource.category}-${resource.resourceIndex}`,
        style: { stroke: EDGE_COLOR, strokeWidth: 2 },
      })),
    [resources],
  )

  const [nodes, setNodes] = useState<FlowNode[]>(nodesFromResources)
  const [edges, setEdges] = useState<Edge[]>(edgesFromResources)

  useEffect(() => {
    setNodes(nodesFromResources)
    setEdges(edgesFromResources)
  }, [nodesFromResources, edgesFromResources])

  const addDroppedResource = useCallback(
    (
      payload: SkillInfoResourceItem,
      category: ResourceCategory,
      position: XYPosition,
    ): void => {
      const meta = resourceMeta[category]
      const id = `resource-${category}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
      const summary = getResourceSummary(payload, meta.label)
      const normalizedPayload = normalizeResource(payload, category)
      const node: ResourceNode = {
        id,
        type: "resource",
        data: {
          kind: "resource",
          category,
          type: meta.type,
          categoryLabel: meta.label,
          name: normalizedPayload.name,
          summary,
          resource: payload,
        },
        position,
        draggable: false,
        selectable: false,
      } satisfies ResourceNode

      setNodes((prev) => [
        ...prev,
        node,
      ])
      setEdges((prev) => [
        ...prev,
        {
          id: `edge-${id}`,
          source: "skill-node",
          target: id,
          style: { stroke: EDGE_COLOR, strokeWidth: 2 },
        },
      ])
    },
    [],
  )

  const handleNodeClick: NodeMouseHandler<FlowNode> = (_, node) => {
    if (node.type !== "resource") return

    const data = node.data
    if (!data?.resource) return

    onSelectResource(normalizeResource(data.resource, data.category))
  }

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center bg-[hsl(var(--secondary))] text-[hsl(var(--muted-foreground))]">
        <Loader2 className="h-4 w-4 animate-spin" />
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex h-full items-center justify-center bg-[hsl(var(--secondary))] px-4 text-sm text-[hsl(var(--destructive))]">
        加载技能资源失败
      </div>
    )
  }

  return (
    <div className="h-full min-h-0 overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[linear-gradient(160deg,hsl(var(--background)),hsl(var(--muted)))]">
      <ReactFlowProvider>
        <FlowCanvas
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodeClick={handleNodeClick}
          onDropResource={addDroppedResource}
        />
      </ReactFlowProvider>
    </div>
  )
}

function FlowCanvas({
  nodes,
  edges,
  nodeTypes,
  onNodeClick,
  onDropResource,
}: {
  nodes: FlowNode[]
  edges: Edge[]
  nodeTypes: NodeTypes
  onNodeClick: NodeMouseHandler<FlowNode>
  onDropResource: (payload: SkillInfoResourceItem, category: ResourceCategory, position: XYPosition) => void
}) {
  const { screenToFlowPosition } = useReactFlow()

  const handleDragOver = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.dataTransfer.dropEffect = "copy"
  }, [])

  const handleDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      event.preventDefault()

      const payloadJson = event.dataTransfer.getData("application/json")
      if (!payloadJson) return

      let payload: DraggedResourcePayload
      try {
        payload = JSON.parse(payloadJson)
      } catch {
        return
      }

      const category = resolveResourceCategory(payload.category, payload.type)
      if (!category) return

      const nameValue = payload.name
      const name = typeof nameValue === "string" ? nameValue.trim() : ""
      if (!name) return

      const position = screenToFlowPosition({ x: event.clientX, y: event.clientY })
      const description =
        typeof payload.description === "string" ? payload.description : ""

      onDropResource(
        {
          name,
          description,
          tags: [],
        } satisfies SkillInfoResourceItem,
        category,
        position,
      )
    },
    [onDropResource, screenToFlowPosition],
  )

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      onNodeClick={onNodeClick}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      fitView
      fitViewOptions={{ padding: 0.25, includeHiddenNodes: false }}
      maxZoom={100}
      nodesDraggable={false}
      nodesConnectable={false}
      zoomOnScroll
      zoomOnPinch
      panOnScroll={false}
      panOnDrag
      proOptions={{ hideAttribution: true }}
    >
      <Background
        variant={BackgroundVariant.Dots}
        gap={26}
        size={1.1}
        color="hsl(var(--border) / 0.8)"
      />
    </ReactFlow>
  )
}

function resolveResourceCategory(
  categoryValue: unknown,
  typeValue: unknown,
): ResourceCategory | null {
  const value = typeof categoryValue === "string" ? categoryValue.toLowerCase() : null
  const fallback = typeof typeValue === "string" ? typeValue.toLowerCase() : null

  const source = value ?? fallback
  if (!source) return null

  if (source === "datasource" || source === "database") return "datasource"
  if (source === "knowledge") return "knowledge"
  if (source === "tools" || source === "tool") return "tools"
  if (source === "agent" || source === "agents") return "agent"
  if (source === "env" || source === "environment") return "env"

  return null
}

const nodeTypes: NodeTypes = {
  skill: SkillNode,
  resource: ResourceNode,
}

function SkillNode({ data }: NodeProps<SkillNode>) {
  return (
    <div
      className="relative flex w-[540px] flex-col rounded-[16px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-2 text-[hsl(var(--foreground))] shadow-xl"
    >
      <SkillVisualization sessionId={data.sessionId} hideResources allowCanvasWheel />
    </div>
  )
}

function ResourceNode({ data }: NodeProps<ResourceNode>) {
  const style = resourceMeta[data.category]

  return (
    <button
      type="button"
      className={`group relative w-56 rounded-xl border bg-[hsl(var(--card))]/80 px-3.5 py-3 text-left transition-all ${
        style.color.border
      } ${style.color.glow} hover:border-[hsl(var(--ring))] hover:bg-[hsl(var(--card))]`}
    >
      <div className="flex items-center gap-2">
        <span className={`inline-flex h-7 w-7 items-center justify-center rounded-full ${style.color.badge}`}>
          <style.icon size={14} className={style.color.badgeText} />
        </span>
        <span className="truncate text-xs uppercase tracking-[0.14em] text-[hsl(var(--muted-foreground))]">
          {data.categoryLabel}
        </span>
      </div>
      <div className="mt-2 text-sm font-semibold text-[hsl(var(--foreground))]">{data.name}</div>
      <div className="mt-2 space-y-1">
        {data.summary.length === 0 ? (
          <p className="text-xs text-[hsl(var(--muted-foreground))]">无可展示配置</p>
        ) : (
          data.summary.map((line) => (
            <p key={line} className="max-w-52 truncate text-xs text-[hsl(var(--muted-foreground))]">
              {line}
            </p>
          ))
        )}
      </div>
    </button>
  )
}

function normalizeResource(
  resource: SkillInfoResourceItem,
  category: ResourceCategory,
): NormalizedFlowResource {
  const rawId = resource.id
  const rawTags = resource.tags
  const tags = Array.isArray(rawTags)
    ? rawTags.filter((tag): tag is string => typeof tag === "string")
    : typeof rawTags === "string"
      ? rawTags
          .split(",")
          .map((tag) => tag.trim())
          .filter(Boolean)
      : []

  return {
    ...resource,
    id: typeof rawId === "string" || typeof rawId === "number" ? String(rawId) : "resource",
    name: resource.name || String(rawId || "未命名资源"),
    description: resource.description || "",
    tags,
    type:
      category === "datasource"
        ? "data"
        : category === "knowledge"
          ? "knowledge"
          : category === "tools"
            ? "tools"
            : category === "env"
              ? "env"
            : "agent",
  } as NormalizedFlowResource
}

function getResourceSummary(resource: SkillInfoResourceItem, fallbackCategoryLabel: string): string[] {
  const rows: string[] = []
  const take = (label: string, value: unknown) => {
    if (value === undefined || value === null) return
    const text = formatSummaryValue(value)
    if (!text.trim()) return
    rows.push(`${label}: ${text}`)
  }

  take("类型", resource.subtype || fallbackCategoryLabel)
  take("驱动", resource.driver)
  take("服务", resource.provider_type)
  take("知识库", resource.kg_name)
  take("基地址", resource.base_url)

  if (resource.config) {
    for (const [key, value] of Object.entries(resource.config)) {
      if (rows.length >= 4) break
      take(key, value)
    }
  }

  return rows.slice(0, 4)
}

function formatSummaryValue(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value)
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return ""
    return value
      .slice(0, 2)
      .map((entry) => formatSummaryValue(entry))
      .filter(Boolean)
      .join(", ")
  }

  if (value === null) return ""

  try {
    return JSON.stringify(value)
  } catch {
    return ""
  }
}
