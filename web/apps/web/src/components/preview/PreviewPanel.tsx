import type { PreviewTarget } from "@/agent"
import { useUiStore } from "@/agent"
import { X } from "lucide-react"
import type { ComponentType } from "react"
import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react"
import { cn } from "../../lib/utils"
import type { TextArtifactDraftState } from "./TextArtifactView"

// biome-ignore lint/suspicious/noExplicitAny: ComponentType generic requires any for dynamic module loading
function lazyNamed<TModule extends Record<string, ComponentType<any>>, TName extends keyof TModule>(
  loader: () => Promise<TModule>,
  name: TName,
) {
  return lazy(async () => ({ default: (await loader())[name] }))
}

const CardPreview = lazyNamed(() => import("./CardPreview"), "CardPreview")
const CapturePreview = lazyNamed(() => import("./CapturePreview"), "CapturePreview")
const CsvPreview = lazyNamed(() => import("./CsvPreview"), "CsvPreview")
const SqlitePreview = lazyNamed(() => import("./SqlitePreview"), "SqlitePreview")
const DiffPreview = lazyNamed(() => import("./DiffPreview"), "DiffPreview")
const DocxPreview = lazyNamed(() => import("./DocxPreview"), "DocxPreview")
const FilePreview = lazyNamed(() => import("./FilePreview"), "FilePreview")
const HtmlPreview = lazyNamed(() => import("./HtmlPreview"), "HtmlPreview")
const IframePreview = lazyNamed(() => import("./IframePreview"), "IframePreview")
const DownloadPreview = lazyNamed(() => import("./DownloadPreview"), "DownloadPreview")
const ImagePreview = lazyNamed(() => import("./ImagePreview"), "ImagePreview")
const ExcelPreview = lazyNamed(() => import("./ExcelPreview"), "ExcelPreview")
const PdfPreview = lazyNamed(() => import("./PdfPreview"), "PdfPreview")
const VideoPreview = lazyNamed(() => import("./VideoPreview"), "VideoPreview")
const AudioPreview = lazyNamed(() => import("./AudioPreview"), "AudioPreview")
const PptPreview = lazyNamed(() => import("./PptPreview"), "PptPreview")
const ResourceHtmlPreview = lazyNamed(() => import("./ResourceHtmlPreview"), "ResourceHtmlPreview")
const ResourceUriPreview = lazyNamed(() => import("./ResourceUriPreview"), "ResourceUriPreview")
const TextArtifactView = lazyNamed(() => import("./TextArtifactView"), "TextArtifactView")

function isTextArtifact(target: PreviewTarget) {
  // html 也算文本产物：代码页签下它走 TextArtifactView 可编辑，
  // 草稿保留、关闭清理、页签脏标记都需要覆盖它，否则未保存的编辑会被静默丢弃。
  return target.type === "file" || target.type === "markdown" || target.type === "html"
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

function PreviewContent({
  target,
  textState,
  onTextStateChange,
  modeControlledByTabBar,
  compactLayout,
}: {
  target: PreviewTarget
  textState?: TextArtifactDraftState
  onTextStateChange: (target: PreviewTarget, nextState: TextArtifactDraftState) => void
  modeControlledByTabBar?: boolean
  compactLayout?: boolean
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
      case "html":
        return (
          <HtmlPreview
            content={target.content}
            filePath={getHtmlServePath(target)}
            fileKey={target.key}
            title={target.title}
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
          <PptPreview
            fileUrl={target.content}
            sourceUrl={target.sourceUrl}
            title={target.title}
            fileKey={target.key}
            revision={target.revision}
          />
        )
      case "docx":
        return <DocxPreview src={target.content} />
      case "excel":
        return <ExcelPreview src={target.content} title={target.title} />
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

  return <Suspense fallback={<PreviewLoading />}>{content}</Suspense>
}

function PreviewLoading() {
  return (
    <div className="flex h-full items-center justify-center px-6 text-sm text-[hsl(var(--muted-foreground))]">
      <p>加载预览中...</p>
    </div>
  )
}

interface Props {
  artifacts: PreviewTarget[]
  activeIndex: number
  /** 预览/代码切换由文件区顶栏接管（普通聊天场景）。 */
  modeControlledByTabBar?: boolean
  /** 隐藏顶部标签栏（移动端全屏预览已有自己的标题栏，避免重复头部）。默认 false。 */
  hideTabBar?: boolean
  compactLayout?: boolean
}

export function PreviewPanel({ artifacts, activeIndex, modeControlledByTabBar, hideTabBar, compactLayout }: Props) {
  const setActive = useUiStore((s) => s.setActiveArtifact)
  const setRightPanelAutoJump = useUiStore((s) => s.setRightPanelAutoJump)
  const unreadArtifactKeys = useUiStore((s) => s.previewUnreadArtifactKeys)
  const closeArtifact = useUiStore((s) => s.closeArtifact)
  const clearAll = useUiStore((s) => s.clearArtifacts)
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

  const handleClearAll = useCallback(() => {
    setTextArtifactStates({})
    clearAll()
  }, [clearAll])

  const handleActivateArtifact = useCallback(
    (artifact: PreviewTarget, index: number) => {
      const artifactId = getArtifactId(artifact)
      setRightPanelAutoJump(unreadArtifactKeys.includes(artifactId))
      setActive(index)
    },
    [setActive, setRightPanelAutoJump, unreadArtifactKeys],
  )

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
      {/* Tab bar */}
      <div
        className={cn(
          "flex items-center gap-1 overflow-x-auto border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.3] pr-1",
          hideTabBar && "hidden",
        )}
      >
        <div className="flex min-w-0 flex-1">
          {artifacts.length > 0 ? (
            artifacts.map((art, i) => (
              <div
                key={`${art.key ?? art.title ?? "tab"}-${i}`}
                role="tab"
                tabIndex={0}
                onClick={() => handleActivateArtifact(art, i)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") handleActivateArtifact(art, i)
                }}
                className={cn(
                  "group relative flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-2.5 py-2 text-xs font-medium transition-colors",
                  i === activeIndex
                    ? "bg-[hsl(var(--background))] text-[hsl(var(--foreground))]"
                    : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]",
                )}
              >
                <span className="min-w-0 max-w-[130px] truncate">{tabTitles[i]}</span>
                {unreadArtifactKeys.includes(getArtifactId(art)) ? (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-violet-500 shadow-[0_0_0_3px_rgba(139,92,246,0.18)]" />
                ) : null}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    closeArtifactWithState(i)
                  }}
                  className="-mr-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded text-[hsl(var(--muted-foreground))] opacity-0 transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))] focus:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))] group-hover:opacity-100"
                  aria-label="关闭预览"
                  title="关闭预览"
                >
                  <X size={11} />
                </button>
                {i === activeIndex ? (
                  <span className="absolute inset-x-0 bottom-0 h-0.5 bg-[hsl(var(--primary))]" />
                ) : null}
              </div>
            ))
          ) : (
            <div className="px-2.5 py-2 text-xs text-[hsl(var(--muted-foreground))]">暂无预览</div>
          )}
        </div>
        <button
          type="button"
          onClick={handleClearAll}
          disabled={artifacts.length === 0}
          className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:opacity-40"
          title="关闭全部"
          aria-label="关闭全部预览"
        >
          <X size={14} />
        </button>
      </div>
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
            />
          ) : (
            <div className="flex h-full items-center justify-center px-6 text-sm text-[hsl(var(--muted-foreground))]">
              <p>暂无预览</p>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
