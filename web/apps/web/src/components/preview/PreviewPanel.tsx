import type { PreviewTarget } from "@blade-hq/agent-kit/react"
import { useUiStore } from "@blade-hq/agent-kit/react"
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
const CsvPreview = lazyNamed(() => import("./CsvPreview"), "CsvPreview")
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
  return target.type === "file" || target.type === "markdown"
}

function getArtifactId(target: PreviewTarget) {
  return target.key ?? target.title ?? target.type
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
}: {
  target: PreviewTarget
  textState?: TextArtifactDraftState
  onTextStateChange: (target: PreviewTarget, nextState: TextArtifactDraftState) => void
}) {
  const artifactId = getArtifactId(target)
  const content = (() => {
    switch (target.type) {
      case "file":
        return (
          <TextArtifactView
            key={`text-${artifactId}`}
            target={target}
            state={resolveTextArtifactState(target, textState)}
            onStateChange={(nextState) => onTextStateChange(target, nextState)}
          />
        )
      case "markdown":
        return (
          <TextArtifactView
            key={`text-${artifactId}`}
            target={target}
            state={resolveTextArtifactState(target, textState)}
            onStateChange={(nextState) => onTextStateChange(target, nextState)}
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
      case "html":
        return (
          <HtmlPreview
            content={target.content}
            filePath={target.key}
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
      case "card":
        return <CardPreview content={target.content} />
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
}

export function PreviewPanel({ artifacts, activeIndex }: Props) {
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
      <div className="flex items-center border-b overflow-x-auto">
        <div className="flex flex-1 min-w-0">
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
                  "group relative flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap border-r px-3 py-1.5 text-xs font-medium transition-colors",
                  i === activeIndex
                    ? "bg-[hsl(var(--background))] text-[hsl(var(--foreground))]"
                    : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]",
                )}
              >
                <span className="max-w-[120px] min-w-0 truncate">{tabTitles[i]}</span>
                {unreadArtifactKeys.includes(getArtifactId(art)) ? (
                  <span className="h-2 w-2 shrink-0 rounded-full bg-violet-500 shadow-[0_0_0_3px_rgba(139,92,246,0.18)]" />
                ) : null}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    closeArtifactWithState(i)
                  }}
                  className="ml-1 flex h-4 w-4 shrink-0 items-center justify-center rounded text-[hsl(var(--muted-foreground))] opacity-0 transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))] focus:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))] group-hover:opacity-100"
                  aria-label="关闭预览"
                  title="关闭预览"
                >
                  <X size={10} />
                </button>
              </div>
            ))
          ) : (
            <div className="px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))]">暂无预览</div>
          )}
        </div>
        <button
          type="button"
          onClick={handleClearAll}
          disabled={artifacts.length === 0}
          className="shrink-0 p-1.5 hover:bg-[hsl(var(--accent))] rounded"
          title="关闭全部"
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
