import { cn } from "@/lib/utils"
import { sessionsApi, type SessionInfo } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { ChevronDown, Code2, Eye, Info, Plus } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { ChatOnlyLayout } from "../../../layouts/ChatOnlyLayout"
import { ChatPreviewLayout } from "../../../layouts/ChatPreviewLayout"
import { DefaultLayout } from "../../../layouts/DefaultLayout"
import { SkillEditorLayout } from "../../../layouts/SkillEditorLayout"
import {
  STUDIO_LAYOUT_TYPES,
  type StudioLayoutTypeDefinition,
  getStudioLayoutType,
} from "./layout-types"

type DesignTab = "basic" | "preview" | "code"

type SessionListItem = {
  id: string
  title?: string | null
  intent?: string | null
  solution?: { layout_type?: string | null } | null
  solution_id?: string | null
}

const DESIGN_TABS: Array<{ id: DesignTab; label: string; icon: typeof Info }> = [
  { id: "basic", label: "基本信息", icon: Info },
  { id: "preview", label: "预览", icon: Eye },
  { id: "code", label: "代码", icon: Code2 },
]

const PREVIEW_CANVAS_WIDTH = 1920
const PREVIEW_CANVAS_HEIGHT = 1080

export function ProdAgentDesignPage() {
  const [selectedLayoutType, setSelectedLayoutType] = useState(STUDIO_LAYOUT_TYPES[0].id)
  const [customLayoutTypes, setCustomLayoutTypes] = useState<StudioLayoutTypeDefinition[]>([])
  const [activeTab, setActiveTab] = useState<DesignTab>("basic")
  const [previewSessionId, setPreviewSessionId] = useState("")
  const [sourceIndex, setSourceIndex] = useState(0)
  const [layoutMenuOpen, setLayoutMenuOpen] = useState(false)
  const [creatingLayout, setCreatingLayout] = useState(false)
  const [newLayoutId, setNewLayoutId] = useState("")

  const layoutTypes = useMemo(
    () => [...STUDIO_LAYOUT_TYPES, ...customLayoutTypes],
    [customLayoutTypes],
  )
  const selected = useMemo(
    () => layoutTypes.find((item) => item.id === selectedLayoutType) ?? getStudioLayoutType(selectedLayoutType),
    [layoutTypes, selectedLayoutType],
  )
  const selectedSource = selected.sourceSections[sourceIndex] ?? selected.sourceSections[0]
  const hasRealRenderer = LAYOUTS_WITH_REAL_RENDERER.has(selected.id)

  const sessionsQuery = useQuery({
    queryKey: ["prod-agent-design", "sessions"],
    queryFn: () => sessionsApi.listSessions() as Promise<SessionListItem[]>,
  })
  const sessions = sessionsQuery.data ?? []
  const matchingSessions = useMemo(
    () =>
      sessions.filter((session) => {
        const layoutType = session.solution?.layout_type
        if (!layoutType) return selected.id === "default"
        return layoutType === selected.id
      }),
    [selected.id, sessions],
  )

  useEffect(() => {
    if (!hasRealRenderer) return
    if (previewSessionId) {
      const current = sessions.find((session) => session.id === previewSessionId)
      const currentLayout = current?.solution?.layout_type
      const currentMatches = currentLayout ? currentLayout === selected.id : selected.id === "default"
      if (currentMatches) return
    }
    const first = matchingSessions[0] ?? sessions[0]
    if (first?.id) {
      setPreviewSessionId(first.id)
    }
  }, [hasRealRenderer, matchingSessions, previewSessionId, selected.id, sessions])

  function selectLayout(layoutType: string) {
    setSelectedLayoutType(layoutType)
    setSourceIndex(0)
    setLayoutMenuOpen(false)
    setCreatingLayout(false)
  }

  function createLayout() {
    const id = normalizeLayoutId(newLayoutId)
    if (!id || layoutTypes.some((item) => item.id === id)) return
    const next: StudioLayoutTypeDefinition = {
      id,
      name: id,
      summary: "新的布局草稿，尚未绑定真实渲染组件。",
      routeBehavior: "未绑定",
      content: ["定义页面内容", "绑定真实布局组件", "补充源码入口"],
      sourceSections: [],
    }
    setCustomLayoutTypes((prev) => [...prev, next])
    setNewLayoutId("")
    selectLayout(id)
  }

  return (
    <div className="h-full overflow-auto border-l border-[hsl(var(--border))] bg-[hsl(var(--background))]">
      <div className="mx-auto flex min-h-full max-w-7xl flex-col gap-4 p-5">
        <div className="flex flex-wrap items-center gap-3">
          <div className="mr-3 text-lg font-semibold">布局设计</div>
          <LayoutMenu
            creatingLayout={creatingLayout}
            layoutMenuOpen={layoutMenuOpen}
            layoutTypes={layoutTypes}
            newLayoutId={newLayoutId}
            selected={selected}
            onCreateLayout={createLayout}
            onNewLayoutIdChange={setNewLayoutId}
            onSelectLayout={selectLayout}
            onSetCreatingLayout={setCreatingLayout}
            onSetLayoutMenuOpen={setLayoutMenuOpen}
          />
          <div className="flex flex-wrap gap-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-0.5">
            {DESIGN_TABS.map((tab) => {
              const Icon = tab.icon
              return (
                <button
                  key={tab.id}
                  type="button"
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs",
                    activeTab === tab.id
                      ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                      : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]",
                  )}
                  onClick={() => setActiveTab(tab.id)}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {tab.label}
                </button>
              )
            })}
          </div>
          {activeTab === "preview" ? (
            <SessionSelect
              disabled={sessionsQuery.isLoading || !hasRealRenderer}
              matchingSessions={matchingSessions}
              previewSessionId={previewSessionId}
              sessions={sessions}
              sessionsLoading={sessionsQuery.isLoading}
              onPreviewSessionChange={setPreviewSessionId}
            />
          ) : null}
        </div>

        {activeTab === "basic" ? (
          <BasicTab selected={selected} />
        ) : activeTab === "preview" ? (
          <PreviewTab
            hasRealRenderer={hasRealRenderer}
            previewSessionId={previewSessionId}
            selected={selected}
          />
        ) : (
          <CodeTab
            selected={selected}
            selectedSource={selectedSource}
            sourceIndex={sourceIndex}
            onSourceIndexChange={setSourceIndex}
          />
        )}
      </div>
    </div>
  )
}

function LayoutMenu({
  creatingLayout,
  layoutMenuOpen,
  layoutTypes,
  newLayoutId,
  selected,
  onCreateLayout,
  onNewLayoutIdChange,
  onSelectLayout,
  onSetCreatingLayout,
  onSetLayoutMenuOpen,
}: {
  creatingLayout: boolean
  layoutMenuOpen: boolean
  layoutTypes: StudioLayoutTypeDefinition[]
  newLayoutId: string
  selected: StudioLayoutTypeDefinition
  onCreateLayout: () => void
  onNewLayoutIdChange: (value: string) => void
  onSelectLayout: (layoutType: string) => void
  onSetCreatingLayout: (value: boolean) => void
  onSetLayoutMenuOpen: (value: boolean | ((open: boolean) => boolean)) => void
}) {
  return (
    <div className="relative">
      <button
        type="button"
        className="inline-flex min-w-44 items-center justify-between gap-2 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-1.5 text-xs"
        onClick={() => onSetLayoutMenuOpen((open) => !open)}
      >
        <span>{selected.name}</span>
        <ChevronDown className="h-3.5 w-3.5 text-[hsl(var(--muted-foreground))]" />
      </button>
      {layoutMenuOpen ? (
        <div className="absolute right-0 top-10 z-30 w-72 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2 shadow-lg">
          <div className="max-h-72 space-y-1 overflow-auto">
            {layoutTypes.map((item) => (
              <button
                key={item.id}
                type="button"
                className={cn(
                  "w-full rounded-md px-2.5 py-1.5 text-left text-xs",
                  selected.id === item.id
                    ? "bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
                    : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted)/0.45)]",
                )}
                onClick={() => onSelectLayout(item.id)}
              >
                <div className="flex items-center justify-between gap-2">
                  <span>{item.name}</span>
                  <code className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px]">
                    {item.id}
                  </code>
                </div>
              </button>
            ))}
          </div>
          <div className="mt-2 border-t border-[hsl(var(--border))] pt-2">
            {creatingLayout ? (
              <div className="space-y-2">
                <input
                  className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2.5 py-1.5 text-xs outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
                  value={newLayoutId}
                  onChange={(event) => onNewLayoutIdChange(event.target.value)}
                  placeholder="layout_type，例如 report-review"
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    className="flex-1 rounded-md bg-[hsl(var(--primary))] px-2.5 py-1.5 text-xs text-[hsl(var(--primary-foreground))] disabled:opacity-50"
                    disabled={!newLayoutId.trim()}
                    onClick={onCreateLayout}
                  >
                    创建
                  </button>
                  <button
                    type="button"
                    className="rounded-md border border-[hsl(var(--border))] px-2.5 py-1.5 text-xs"
                    onClick={() => {
                      onSetCreatingLayout(false)
                      onNewLayoutIdChange("")
                    }}
                  >
                    取消
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="flex w-full items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted)/0.45)]"
                onClick={() => onSetCreatingLayout(true)}
              >
                <Plus className="h-3.5 w-3.5" />
                新建布局
              </button>
            )}
          </div>
        </div>
      ) : null}
    </div>
  )
}

function BasicTab({
  selected,
}: {
  selected: StudioLayoutTypeDefinition
}) {
  return (
    <section className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
      <div className="mb-3 text-sm font-medium">布局定义</div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <InfoField label="名称" value={selected.name} />
        <InfoField label="layout_type" value={selected.id} mono />
        <InfoField label="渲染链路" value={selected.routeBehavior} mono wide />
        <InfoField label="说明" value={selected.summary} wide />
      </div>
      <div className="mt-4">
        <div className="mb-2 text-xs text-[hsl(var(--muted-foreground))]">页面内容</div>
        <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
          {selected.content.map((item) => (
            <div
              key={item}
              className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-xs"
            >
              {item}
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}

function InfoField({
  label,
  mono,
  value,
  wide,
}: {
  label: string
  mono?: boolean
  value: string
  wide?: boolean
}) {
  return (
    <div className={wide ? "md:col-span-2" : undefined}>
      <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">{label}</div>
      <div
        className={cn(
          "rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm",
          mono && "font-mono text-xs",
        )}
      >
        {value}
      </div>
    </div>
  )
}

function PreviewTab({
  hasRealRenderer,
  previewSessionId,
  selected,
}: {
  hasRealRenderer: boolean
  previewSessionId: string
  selected: StudioLayoutTypeDefinition
}) {
  const frameRef = useRef<HTMLDivElement | null>(null)
  const [scale, setScale] = useState(1)
  const sessionQuery = useQuery({
    enabled: hasRealRenderer && Boolean(previewSessionId),
    queryKey: ["prod-agent-design", "session", previewSessionId],
    queryFn: () => sessionsApi.getSession(previewSessionId),
  })

  useEffect(() => {
    const frame = frameRef.current
    if (!frame) return

    const updateScale = () => {
      const rect = frame.getBoundingClientRect()
      const nextScale = Math.min(
        rect.width / PREVIEW_CANVAS_WIDTH,
        rect.height / PREVIEW_CANVAS_HEIGHT,
        1,
      )
      setScale(Number(nextScale.toFixed(4)))
    }

    updateScale()
    const observer = new ResizeObserver(updateScale)
    observer.observe(frame)
    return () => observer.disconnect()
  }, [])

  return (
    <section>
      <div className="flex h-[calc(100vh-190px)] min-h-[460px] items-center justify-center">
        <div
          className="box-border flex max-h-full max-w-full items-center justify-center rounded-[22px] bg-neutral-300 p-2.5 shadow-inner"
          style={{
            aspectRatio: `${PREVIEW_CANVAS_WIDTH} / ${PREVIEW_CANVAS_HEIGHT}`,
            width: `min(100%, calc((100vh - 190px) * ${PREVIEW_CANVAS_WIDTH / PREVIEW_CANVAS_HEIGHT}))`,
          }}
        >
          <div
            ref={frameRef}
            className="max-h-full max-w-full overflow-hidden rounded-xl bg-[hsl(var(--background))] outline outline-1 outline-neutral-400"
            style={{
              aspectRatio: `${PREVIEW_CANVAS_WIDTH} / ${PREVIEW_CANVAS_HEIGHT}`,
              width: "100%",
            }}
          >
        {!hasRealRenderer ? (
          <div className="flex h-full items-center justify-center px-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
            新布局已加入 layout_type 表。绑定真实 React 布局组件后，这里会渲染原始代码对应的页面。
          </div>
        ) : previewSessionId ? (
          <div
            className="relative overflow-hidden"
            style={{
              width: PREVIEW_CANVAS_WIDTH * scale,
              height: PREVIEW_CANVAS_HEIGHT * scale,
            }}
          >
            <div
              className="prod-agent-design-preview-canvas origin-top-left overflow-hidden"
              style={{
                width: PREVIEW_CANVAS_WIDTH,
                height: PREVIEW_CANVAS_HEIGHT,
                transform: `scale(${scale})`,
              }}
            >
              <PreviewRenderer
                layoutType={selected.id}
                session={sessionQuery.data ?? null}
                sessionId={previewSessionId}
              />
            </div>
          </div>
        ) : (
          <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
            请选择一个会话后预览真实布局。
          </div>
        )}
          </div>
        </div>
      </div>
    </section>
  )
}

const LAYOUTS_WITH_REAL_RENDERER = new Set(["default", "skill-editor", "chat-preview", "chat-only"])

function PreviewRenderer({
  layoutType,
  session,
  sessionId,
}: {
  layoutType: string
  session: SessionInfo | null
  sessionId: string
}) {
  if (layoutType === "skill-editor") {
    return <SkillEditorLayout sessionId={sessionId} initialMessage={null} />
  }
  if (layoutType === "chat-only") {
    if (!session) return <PreviewLoading />
    return <ChatOnlyLayout session={session} sessionId={sessionId} />
  }
  if (layoutType === "chat-preview") {
    if (!session) return <PreviewLoading />
    if (!session.solution) {
      return <PreviewUnavailable label="当前会话缺少 Solution 配置" />
    }
    return <ChatPreviewLayout session={session} sessionId={sessionId} solution={session.solution} />
  }
  return <DefaultLayout sessionId={sessionId} />
}

function PreviewLoading() {
  return (
    <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
      加载预览会话中...
    </div>
  )
}

function PreviewUnavailable({ label }: { label: string }) {
  return (
    <div className="flex h-full items-center justify-center px-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
      {label}
    </div>
  )
}

function SessionSelect({
  disabled,
  matchingSessions,
  previewSessionId,
  sessions,
  sessionsLoading,
  onPreviewSessionChange,
}: {
  disabled: boolean
  matchingSessions: SessionListItem[]
  previewSessionId: string
  sessions: SessionListItem[]
  sessionsLoading: boolean
  onPreviewSessionChange: (sessionId: string) => void
}) {
  const sessionOptions = matchingSessions.length > 0 ? matchingSessions : sessions

  return (
    <select
      className="w-44 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-1.5 text-xs outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
      value={previewSessionId}
      onChange={(event) => onPreviewSessionChange(event.target.value)}
      disabled={disabled}
    >
      <option value="">{sessionsLoading ? "加载会话中..." : "选择用于预览的会话"}</option>
      {sessionOptions.map((session) => (
        <option key={session.id} value={session.id}>
          {session.title || session.intent || session.id}
        </option>
      ))}
    </select>
  )
}

function CodeTab({
  selected,
  selectedSource,
  sourceIndex,
  onSourceIndexChange,
}: {
  selected: StudioLayoutTypeDefinition
  selectedSource?: StudioLayoutTypeDefinition["sourceSections"][number]
  sourceIndex: number
  onSourceIndexChange: (index: number) => void
}) {
  return (
    <section className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] px-3 py-2 text-sm font-medium">
        <Code2 className="h-4 w-4" />
        源代码
      </div>
      <div className="flex flex-wrap gap-2 border-b border-[hsl(var(--border))] p-2">
        {selected.sourceSections.map((section, index) => (
          <button
            key={section.file}
            type="button"
            className={cn(
              "rounded-md px-2.5 py-1 text-xs",
              sourceIndex === index
                ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                : "border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))]",
            )}
            onClick={() => onSourceIndexChange(index)}
          >
            {section.label}
          </button>
        ))}
      </div>
      {selectedSource ? (
        <>
          <div className="border-b border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.35)] px-3 py-2 font-mono text-xs text-[hsl(var(--muted-foreground))]">
            {selectedSource.file}
          </div>
          <pre className="max-h-[640px] overflow-auto p-3 text-xs leading-5">
            <code>{selectedSource.code}</code>
          </pre>
        </>
      ) : (
        <div className="p-4 text-sm text-[hsl(var(--muted-foreground))]">
          该布局尚未配置源码入口。
        </div>
      )}
    </section>
  )
}

function normalizeLayoutId(value: string) {
  return value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "")
}
