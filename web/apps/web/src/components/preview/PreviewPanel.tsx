import type { PreviewTarget } from "@/agent"
import { useUiStore } from "@/agent"
import { Tabs, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import { X } from "lucide-react"
import { Suspense, useCallback, useEffect, useMemo, useState } from "react"
import { cn } from "../../lib/utils"
import { ChunkErrorBoundary } from "../common/ChunkErrorBoundary"
import { AudioPreview } from "./AudioPreview"
import { CapturePreview } from "./CapturePreview"
import { CardPreview } from "./CardPreview"
import { CsvPreview } from "./CsvPreview"
import { DiffPreview } from "./DiffPreview"
import { DownloadPreview } from "./DownloadPreview"
import { FilePreview } from "./FilePreview"
import { HtmlPreview } from "./HtmlPreview"
import { IframePreview } from "./IframePreview"
import { ImagePreview } from "./ImagePreview"
import { PdfPreview } from "./PdfPreview"
import { PreviewLoading } from "./PreviewLoading"
import { LazyDocxPreview, LazyExcelPreview, LazyPptPreview } from "./preview-loaders"
import { ResourceHtmlPreview } from "./ResourceHtmlPreview"
import { ResourceUriPreview } from "./ResourceUriPreview"
import { isHtmlFilePreview, ManualHtmlPreview } from "./ManualHtmlPreview"
import { SessionFilePreview } from "./SessionFilePreview"
import { SqlitePreview } from "./SqlitePreview"
import { TextArtifactView } from "./TextArtifactView"
import type { TextArtifactDraftState } from "./TextArtifactView"
import { VideoPreview } from "./VideoPreview"

function isTextArtifact(target: PreviewTarget) {
  // html 也算文本产物：代码页签下它走 TextArtifactView 可编辑，
  // 草稿保留、关闭清理、页签脏标记都需要覆盖它，否则未保存的编辑会被静默丢弃。
  return target.type === "file" || target.type === "markdown" || target.type === "html" || target.type === "resource-file"
}

function getArtifactId(target: PreviewTarget) {
  return target.key ?? target.title ?? target.type
}

export function getHtmlServePath(target: PreviewTarget) {
  return target.servePath
}

function getDefaultTextArtifactState(target: PreviewTarget): TextArtifactDraftState {
  return {
    draftContent: target.content,
    baselineContent: target.content,
    isDirty: false,
    isEditing: false,
    saveStatus: "idle",
  }
}

function resolveTextArtifactState(
  target: PreviewTarget,
  state?: TextArtifactDraftState,
): TextArtifactDraftState {
  if (!state) {
    return getDefaultTextArtifactState(target)
  }

  if (state.isDirty) {
    return state
  }

  if (state.draftContent === target.content && state.baselineContent === target.content) {
    return state
  }

  return {
    ...state,
    draftContent: target.content,
    baselineContent: target.content,
    isDirty: false,
    saveStatus: state.saveStatus === "saving" ? "idle" : state.saveStatus,
  }
}

/**
 * 一个 PreviewTarget → 对应的 previewer。
 *
 * 导出是给协同空间的大屏复用的（`components/chat-room/RoomFilePreview.tsx`）：
 * PDF / Excel / Word / PPT / CSV / SQLite / 视频 / 音频 这些格式的边角已经在各自
 * previewer 里处理过了，不该再写第二套。
 *
 * 注意 `file` / `markdown` 走的 `TextArtifactView` **绑着 activeSessionId**，
 * 编辑后往会话的文件接口存盘。不属于任何会话的内容（比如群文件）不要走这两个
 * 类型，改用 MarkdownPreview / FilePreview。
 */
function PreviewContentBody({
  target,
  textState,
  onTextStateChange,
  modeControlledByTabBar,
  compactLayout,
  onOpenApplicationPreview,
}: {
  target: PreviewTarget
  textState?: TextArtifactDraftState
  onTextStateChange: (target: PreviewTarget, nextState: TextArtifactDraftState) => void
  modeControlledByTabBar?: boolean
  compactLayout?: boolean
  onOpenApplicationPreview?: () => void
}) {
  const artifactId = getArtifactId(target)
  const filePreviewMode = useUiStore((s) => s.filePreviewMode)
  // 顶栏「代码」页签下，HTML 产物也应显示源码（其内容本身就是文本），
  // 否则渲染态 iframe 让代码页签形同虚设。
  const htmlAsSource =
    target.type === "html" && Boolean(modeControlledByTabBar) && filePreviewMode === "source"
  const content = (() => {
    if (target.type === "file" || target.type === "markdown" || htmlAsSource) {
      return (
        <TextArtifactView
          key={`text-${artifactId}`}
          target={target}
          state={resolveTextArtifactState(target, textState)}
          onStateChange={(nextState) => onTextStateChange(target, nextState)}
          modeControlledByTabBar={modeControlledByTabBar}
          compactLayout={compactLayout}
        />
      )
    }
    switch (target.type) {
      case "resource-file":
        return (
          <SessionFilePreview target={target}>
            {(file) => <PreviewContentBody
              target={file}
              textState={textState}
              onTextStateChange={onTextStateChange}
              modeControlledByTabBar={modeControlledByTabBar}
              compactLayout={compactLayout}
              onOpenApplicationPreview={onOpenApplicationPreview}
            />}
          </SessionFilePreview>
        )
      case "html":
        return (
          <HtmlPreview
            content={target.content}
            revision={target.revision}
            bridgeSessionId={target.bridgeSessionId}
            filePath={getHtmlServePath(target)}
            fileKey={target.key}
            title={target.title}
            onOpenApplicationPreview={onOpenApplicationPreview}
          />
        )
      case "image":
        return <ImagePreview src={target.content} />
      case "url":
        return <IframePreview url={target.content} />
      case "download":
        return (
          <DownloadPreview
            url={target.content}
            title={target.title}
          />
        )
      case "resource-html":
        return <ResourceHtmlPreview target={target} />
      case "resource-uri":
        return <ResourceUriPreview target={target} />
      case "pdf":
        return <PdfPreview url={target.content} title={target.title} />
      case "video":
        return <VideoPreview src={target.content} title={target.title} />
      case "audio":
        return <AudioPreview src={target.content} title={target.title} />
      case "ppt":
        return (
          <LazyPptPreview
            fileUrl={target.content}
            sourceUrl={target.sourceUrl}
            title={target.title}
            fileKey={target.key}
            revision={target.revision}
          />
        )
      case "docx":
        return <LazyDocxPreview src={target.content} />
      case "excel":
        return <LazyExcelPreview src={target.content} title={target.title} />
      case "csv":
        return <CsvPreview content={target.content} title={target.title} />
      case "sqlite":
        return (
          <SqlitePreview
            apiPath={target.content}
            downloadUrl={target.sourceUrl}
            title={target.title}
          />
        )
      case "card":
        return <CardPreview content={target.content} />
      case "capture":
        return <CapturePreview streamId={target.content} revision={target.revision} />
      case "diff":
        return (
          <DiffPreview
            oldContent={target.oldContent ?? ""}
            newContent={target.content}
            title={target.title}
          />
        )
      default:
        return <FilePreview content={target.content} title={target.title} />
    }
  })()

  return (
    <ChunkErrorBoundary label="预览">
      <Suspense fallback={<PreviewLoading />}>{content}</Suspense>
    </ChunkErrorBoundary>
  )
}

export function PreviewContent(props: Parameters<typeof PreviewContentBody>[0]) {
  const mode = useUiStore((state) => state.filePreviewMode)
  if (isHtmlFilePreview(props.target)
    && !(props.modeControlledByTabBar && mode === "source")) {
    return <ManualHtmlPreview target={props.target}>
      {(target) => <PreviewContentBody {...props} target={target} />}
    </ManualHtmlPreview>
  }
  return <PreviewContentBody {...props} />
}

interface Props {
  artifacts: PreviewTarget[]
  activeIndex: number
  /** 预览/代码切换由文件区顶栏接管（普通聊天场景）。 */
  modeControlledByTabBar?: boolean
  /** 隐藏顶部标签栏（移动端全屏预览已有自己的标题栏，避免重复头部）。默认 false。 */
  hideTabBar?: boolean
  compactLayout?: boolean
  /** Enables Vite-entry handoff only when this session is a known app-dev project. */
  appDevPreviewSessionId?: string
}

export function PreviewPanel({ artifacts, activeIndex, modeControlledByTabBar, hideTabBar, compactLayout, appDevPreviewSessionId }: Props) {
  const setActive = useUiStore((s) => s.setActiveArtifact)
  const unreadArtifactKeys = useUiStore((s) => s.previewUnreadArtifactKeys)
  const closeArtifact = useUiStore((s) => s.closeArtifact)
  const [textArtifactStates, setTextArtifactStates] = useState<Record<string, TextArtifactDraftState>>({})

  const active = artifacts[activeIndex]
  const activeArtifactId = active ? getArtifactId(active) : null
  const activeTextState = activeArtifactId ? textArtifactStates[activeArtifactId] : undefined

  const handleTextStateChange = useCallback(
    (target: PreviewTarget, nextState: TextArtifactDraftState) => {
      const artifactId = getArtifactId(target)
      setTextArtifactStates((currentStates) => ({
        ...currentStates,
        [artifactId]: nextState,
      }))
    },
    [],
  )

  const closeArtifactWithState = useCallback(
    (index: number) => {
      const artifact = artifacts[index]
      if (artifact && isTextArtifact(artifact)) {
        const artifactId = getArtifactId(artifact)
        setTextArtifactStates((currentStates) => {
          if (!(artifactId in currentStates)) {
            return currentStates
          }

          const nextStates = { ...currentStates }
          delete nextStates[artifactId]
          return nextStates
        })
      }
      closeArtifact(index)
    },
    [artifacts, closeArtifact],
  )

  const handleActivateArtifact = useCallback(
    (index: number) => {
      setActive(index)
    },
    [setActive],
  )

  const openApplicationPreview = useCallback(() => {
    if (!appDevPreviewSessionId) return
    useUiStore.getState().setActiveRightTab("vibe-preview", appDevPreviewSessionId)
  }, [appDevPreviewSessionId])

  useEffect(() => {
    const openArtifactIds = new Set(artifacts.filter(isTextArtifact).map((artifact) => getArtifactId(artifact)))
    setTextArtifactStates((currentStates) => {
      const nextEntries = Object.entries(currentStates).filter(([artifactId]) => openArtifactIds.has(artifactId))
      if (nextEntries.length === Object.keys(currentStates).length) {
        return currentStates
      }
      return Object.fromEntries(nextEntries)
    })
  }, [artifacts])

  const tabTitles = useMemo(
    () =>
      artifacts.map((artifact) => {
        const artifactId = getArtifactId(artifact)
        const textState = isTextArtifact(artifact)
          ? resolveTextArtifactState(artifact, textArtifactStates[artifactId])
          : null
        const baseTitle = artifact.title ?? artifact.type

        return textState?.isDirty ? `• ${baseTitle}` : baseTitle
      }),
    [artifacts, textArtifactStates],
  )

  return (
    <div className="flex h-full flex-col">
      {/* Tab bar：可关闭的文档页签。关闭按钮不能嵌在页签按钮里（按钮套按钮），所以和页签按钮
          并排放在同一个外层里，绝对定位到页签右侧，页签按钮右边留出它的位置。 */}
      <Tabs
        value={activeIndex >= 0 ? String(activeIndex) : ""}
        onValueChange={(value) => handleActivateArtifact(Number(value))}
        className={cn(
          "flex items-center overflow-x-auto border-b border-border bg-[hsl(var(--muted))/0.3] pr-1",
          hideTabBar && "hidden",
        )}
      >
        {artifacts.length > 0 ? (
          <TabsList className="flex">
            {artifacts.map((art, i) => (
              <div key={`${art.key ?? art.title ?? "tab"}-${i}`} className="group relative flex shrink-0">
                <TabsTrigger
                  value={String(i)}
                  className={cn(
                    "preview-doc-tab flex cursor-pointer items-center gap-1.5 whitespace-nowrap py-2 pr-[30px] pl-2.5 text-xs font-medium transition-colors",
                    i === activeIndex
                      ? "bg-background text-foreground"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  <span className="min-w-0 max-w-[130px] truncate">{tabTitles[i]}</span>
                  {unreadArtifactKeys.includes(getArtifactId(art)) ? (
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-foreground" />
                  ) : null}
                  {i === activeIndex ? (
                    <span className="absolute inset-x-0 bottom-0 h-0.5 bg-primary" />
                  ) : null}
                </TabsTrigger>
                <button
                  type="button"
                  onClick={() => closeArtifactWithState(i)}
                  className="preview-doc-tab-close absolute top-1/2 right-2 flex h-4 w-4 shrink-0 -translate-y-1/2 items-center justify-center rounded text-muted-foreground opacity-0 [@media(hover:none)]:opacity-100 transition-colors hover:bg-muted hover:text-foreground focus:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
                  aria-label="关闭预览"
                  title="关闭预览"
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </TabsList>
        ) : (
          <div className="px-2.5 py-2 text-xs text-muted-foreground">暂无预览</div>
        )}
      </Tabs>
      {/* Content */}
      <div className="relative min-h-0 flex-1">
        <div className="h-full overflow-auto">
          {active ? (
            <PreviewContent
              key={activeArtifactId ?? "active-preview"}
              target={active}
              textState={activeTextState}
              onTextStateChange={handleTextStateChange}
              modeControlledByTabBar={modeControlledByTabBar}
              compactLayout={compactLayout}
              onOpenApplicationPreview={appDevPreviewSessionId ? openApplicationPreview : undefined}
            />
          ) : (
            <div className="flex h-full items-center justify-center px-6 text-sm text-muted-foreground">
              <p>暂无预览</p>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
