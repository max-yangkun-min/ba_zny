
import {
  BookOpen,
  Bot,
  Database,
  FileCode,
  FileText,
  ListOrdered,
  ScrollText,
  Share2,
  Tag,
  User,
  Wrench,
  CheckCircle2,
  AlertCircle,
} from "lucide-react"
import {
  Handle,
  type Node,
  type NodeProps,
  Position,
} from "@xyflow/react"
import {
  GRAPH_RESOURCE_THEME,
  GRAPH_ROLE_THEME,
  GRAPH_SKILL_THEME,
  GRAPH_SOLUTION_THEME,
  GraphHandles,
  type MeasuredSize,
  NODE_WIDTH,
  type SkillNodeData,
  columnCardStyle,
  hexAlpha,
  useNodeMeasurement,
} from "./solution-flow-graph"

// ===== Custom Node Components =====

export type SolutionNodeData = {
  name: string
  description: string
  roleHandles?: Array<{ roleId: string; topPercent: number }>
  onMeasured?: (id: string, size: MeasuredSize) => void
}

export function SolutionNode({ id, data }: NodeProps<Node<SolutionNodeData>>) {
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
          <div className="truncate text-base font-bold text-foreground">{data.name}</div>
          {data.description && (
            <div className="mt-0.5 line-clamp-2 text-[10px] leading-relaxed text-muted-foreground">
              {data.description}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export function RoleNode({ id, data }: NodeProps<Node<{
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
            <span className="truncate text-sm font-semibold text-foreground">{data.name}</span>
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
            <div className="mt-1 line-clamp-2 text-[10px] leading-relaxed text-muted-foreground">
              {data.description}
            </div>
          )}
          <div className="mt-2 flex items-center gap-2 text-[9px] text-muted-foreground">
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

export function SkillNode({ id, data }: NodeProps<Node<SkillNodeData & { onMeasured?: (id: string, size: MeasuredSize) => void }>>) {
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
            <span className="truncate text-sm font-semibold text-foreground">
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
      <div className="mt-2 line-clamp-2 min-h-[28px] text-[10px] leading-relaxed text-muted-foreground">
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
            <span className="text-[8px] text-muted-foreground/60">
              · 共 {data.version_count} 个版本
            </span>
          )}
        </div>
      )}

    </div>
  )
}

export const resourceIcons: Record<string, typeof Wrench> = {
  tool: Wrench,
  data: Database,
  knowledge: BookOpen,
  agent: Bot,
  datasource: Database,
  references: FileText,
  reference: FileText,
  resource: Database,
}
export const resourceLabels: Record<string, string> = {
  tool: "工具",
  data: "data",
  resource: "resource",
  references: "references",
  knowledge: "知识库",
  agent: "智能体",
  datasource: "数据源",
  reference: "引用",
}

export function ResourceNode({ id, data }: NodeProps<Node<{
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
            <span className="truncate text-sm font-semibold text-foreground">{displayName}</span>
            <span
              className="shrink-0 rounded-full px-1.5 py-0.5 text-[8px] font-medium"
              style={{
                backgroundColor: hexAlpha(t.accent, 0.15),
                color: t.muted,
              }}
            >{label}</span>
          </div>
          {data.file_path && (
            <div className="mt-1 truncate font-mono text-[9px] text-muted-foreground">
              {data.file_path}
            </div>
          )}
          {data.description && (
            <div className="mt-1 line-clamp-2 text-[10px] leading-relaxed text-muted-foreground">
              {data.description}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

