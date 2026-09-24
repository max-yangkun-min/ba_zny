import { cn } from "@/lib/utils"
import { sessionsApi } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { ChevronDown, Code2, Eye, Info, Plus } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { queryKeys } from "@/lib/query-keys"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@blade-hq/ui/composites/select"
import { SegmentedTabs } from "../SegmentedTabs"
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

const DESIGN_TAB_ITEMS = DESIGN_TABS.map((tab) => {
  const Icon = tab.icon
  return {
    value: tab.id,
    label: (
      <>
        <Icon className="size-3.5" />
        {tab.label}
      </>
    ),
  }
})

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
    queryKey: queryKeys.prodAgents.designSessions,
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
    <div className="h-full overflow-auto border-l border-border bg-background">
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
          <SegmentedTabs
            aria-label="布局设计视图"
            value={activeTab}
            onValueChange={setActiveTab}
            items={DESIGN_TAB_ITEMS}
            className="flex flex-wrap gap-1 rounded-md border border-border bg-card p-0.5"
            itemClassName="gap-1.5 rounded px-2.5 py-1 hover:bg-muted data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:hover:bg-primary data-[state=on]:hover:text-primary-foreground"
          />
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
  onSetLayoutMenuOpen: (value: boolean) => void
}) {
  // 用 Popover 而不是 DropdownMenu：菜单底部带「新建布局」输入框，菜单的键盘导航与
  // 悬停抢焦点会打断输入。
  return (
    <Popover open={layoutMenuOpen} onOpenChange={onSetLayoutMenuOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex min-w-44 items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
        >
          <span>{selected.name}</span>
          <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-72 gap-0 rounded-lg border border-border bg-background p-2 shadow-lg ring-0"
      >
        <div className="max-h-72 space-y-1 overflow-auto">
          {layoutTypes.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={selected.id === item.id}
              className={cn(
                "w-full rounded-md px-2.5 py-1.5 text-left text-xs",
                selected.id === item.id
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-muted/45",
              )}
              onClick={() => onSelectLayout(item.id)}
            >
              <div className="flex items-center justify-between gap-2">
                <span>{item.name}</span>
                <code className="rounded bg-muted px-1.5 py-0.5 text-[10px]">
                  {item.id}
                </code>
              </div>
            </button>
          ))}
        </div>
        <div className="mt-2 border-t border-border pt-2">
          {creatingLayout ? (
            <div className="space-y-2">
              <input
                className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs outline-none focus:ring-2 focus:ring-ring"
                value={newLayoutId}
                onChange={(event) => onNewLayoutIdChange(event.target.value)}
                placeholder="layout_type，例如 report-review"
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  className="flex-1 rounded-md bg-primary px-2.5 py-1.5 text-xs text-primary-foreground disabled:opacity-50"
                  disabled={!newLayoutId.trim()}
                  onClick={onCreateLayout}
                >
                  创建
                </button>
                <button
                  type="button"
                  className="rounded-md border border-border px-2.5 py-1.5 text-xs"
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
              className="flex w-full items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-muted/45"
              onClick={() => onSetCreatingLayout(true)}
            >
              <Plus className="h-3.5 w-3.5" />
              新建布局
            </button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function BasicTab({
  selected,
}: {
  selected: StudioLayoutTypeDefinition
}) {
  return (
    <section className="rounded-lg border border-border bg-card p-4">
      <div className="mb-3 text-sm font-medium">布局定义</div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <InfoField label="名称" value={selected.name} />
        <InfoField label="layout_type" value={selected.id} mono />
        <InfoField label="渲染链路" value={selected.routeBehavior} mono wide />
        <InfoField label="说明" value={selected.summary} wide />
      </div>
      <div className="mt-4">
        <div className="mb-2 text-xs text-muted-foreground">页面内容</div>
        <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
          {selected.content.map((item) => (
            <div
              key={item}
              className="rounded-md border border-border bg-background px-3 py-2 text-xs"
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
      <div className="mb-1 text-xs text-muted-foreground">{label}</div>
      <div
        className={cn(
          "rounded-md border border-border bg-background px-3 py-2 text-sm",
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
            className="max-h-full max-w-full overflow-hidden rounded-xl bg-background outline outline-1 outline-neutral-400"
            style={{
              aspectRatio: `${PREVIEW_CANVAS_WIDTH} / ${PREVIEW_CANVAS_HEIGHT}`,
              width: "100%",
            }}
          >
        {!hasRealRenderer ? (
          <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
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
              <PreviewRenderer layoutType={selected.id} sessionId={previewSessionId} />
            </div>
          </div>
        ) : (
          <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
            请选择一个会话后预览真实布局。
          </div>
        )}
          </div>
        </div>
      </div>
    </section>
  )
}

const LAYOUTS_WITH_REAL_RENDERER = new Set(["default", "skill-editor"])

function PreviewRenderer({ layoutType, sessionId }: { layoutType: string; sessionId: string }) {
  if (layoutType === "skill-editor") {
    return <SkillEditorLayout sessionId={sessionId} initialMessage={null} />
  }
  return <DefaultLayout sessionId={sessionId} />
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
    <Select value={previewSessionId} onValueChange={onPreviewSessionChange} disabled={disabled}>
      <SelectTrigger className="w-44 rounded-md border-border bg-card px-2.5 py-1.5 text-xs data-[size=default]:h-auto focus-visible:ring-2 focus-visible:ring-ring dark:bg-card dark:hover:bg-card">
        <SelectValue placeholder={sessionsLoading ? "加载会话中..." : "选择用于预览的会话"} />
      </SelectTrigger>
      <SelectContent position="popper">
        {sessionOptions.map((session) => (
          <SelectItem key={session.id} value={session.id}>
            {session.title || session.intent || session.id}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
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
    <section className="rounded-lg border border-border bg-card">
      <div className="flex items-center gap-2 border-b border-border px-3 py-2 text-sm font-medium">
        <Code2 className="h-4 w-4" />
        源代码
      </div>
      <SegmentedTabs
        aria-label="源码文件"
        value={String(sourceIndex)}
        onValueChange={(value) => onSourceIndexChange(Number(value))}
        items={selected.sourceSections.map((section, index) => ({
          value: String(index),
          label: section.label,
        }))}
        className="flex w-full flex-wrap gap-2 rounded-none border-0 border-b border-border p-2"
        itemClassName="rounded-md border border-border px-2.5 py-1 data-[state=on]:border-0 data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:hover:bg-primary data-[state=on]:hover:text-primary-foreground"
      />
      {selectedSource ? (
        <>
          <div className="border-b border-border bg-muted/35 px-3 py-2 font-mono text-xs text-muted-foreground">
            {selectedSource.file}
          </div>
          <pre className="max-h-[640px] overflow-auto p-3 text-xs leading-5">
            <code>{selectedSource.code}</code>
          </pre>
        </>
      ) : (
        <div className="p-4 text-sm text-muted-foreground">
          该布局尚未配置源码入口。
        </div>
      )}
    </section>
  )
}

function normalizeLayoutId(value: string) {
  return value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "")
}
