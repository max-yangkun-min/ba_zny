import type { PreviewTarget } from "@/agent"
import { useBladeClient, useUiStore } from "@/agent"
import { Tabs, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import { Code2, FileSpreadsheet, FileText, Globe, Image as ImageIcon, type LucideIcon, X } from "lucide-react"
import { type ReactNode, Suspense, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { cn } from "../../lib/utils"
import { ChunkErrorBoundary } from "../common/ChunkErrorBoundary"
import { PreviewHeaderToolsContext } from "./preview-header-slot"
import { AudioPreview } from "./AudioPreview"
import { CapturePreview } from "./CapturePreview"
import { CardPreview } from "./CardPreview"
import { DownloadPreview } from "./DownloadPreview"
import { FileOpenerSurface } from "./FileOpenerSurface"
import { FilePreview } from "./FilePreview"
import { HtmlPreview } from "./HtmlPreview"
import { IframePreview } from "./IframePreview"
import { ImagePreview } from "./ImagePreview"
import { PdfPreview } from "./PdfPreview"
import { PreviewLoading } from "./PreviewLoading"
import { LazyCsvPreview, LazyDiffPreview, LazyDocxPreview, LazyExcelPreview, LazyPptPreview } from "./preview-loaders"
import { ResourceHtmlPreview } from "./ResourceHtmlPreview"
import { ResourceUriPreview } from "./ResourceUriPreview"
import { isHtmlFilePreview, ManualHtmlPreview } from "./ManualHtmlPreview"
import { SessionFilePreview } from "./SessionFilePreview"
import { SqlitePreview } from "./SqlitePreview"
import { TextArtifactView } from "./TextArtifactView"
import type { TextArtifactDraftState } from "./TextArtifactView"
import { VideoPreview } from "./VideoPreview"
import { fileExtension, matchingFileOpeners, resolveSessionPreviewFile } from "./file-openers"

function isTextArtifact(target: PreviewTarget) {
  // html 也算文本产物：代码页签下它走 TextArtifactView 可编辑，
  // 草稿保留、关闭清理、页签脏标记都需要覆盖它，否则未保存的编辑会被静默丢弃。
  return target.type === "file" || target.type === "markdown" || target.type === "html" || target.type === "resource-file"
}

function getArtifactId(target: PreviewTarget) {
  return target.key ?? target.title ?? target.type
}

function resolveArtifactIcon(target: PreviewTarget): LucideIcon {
  if (target.type === "html" || target.type === "resource-html" || target.type === "url") {
    return Globe
  }
  if (target.type === "image") return ImageIcon
  if (target.type === "excel" || target.type === "csv") return FileSpreadsheet
  const ext = fileExtension(target.key ?? target.title ?? "")
  if (["html", "htm"].includes(ext)) return Globe
  if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(ext)) return ImageIcon
  if (["xlsx", "xls", "csv"].includes(ext)) return FileSpreadsheet
  if (["ts", "tsx", "js", "jsx", "py", "go", "json", "css", "sh", "sql", "yaml", "yml"].includes(ext)) {
    return Code2
  }
  return FileText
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
            modeControlledByTabBar={modeControlledByTabBar}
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
        return <LazyCsvPreview content={target.content} title={target.title} />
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
          <LazyDiffPreview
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
  sessionId?: string
  activeIndex: number
  modeControlledByTabBar?: boolean
  hideTabBar?: boolean
  compactLayout?: boolean
  /** Enables Vite-entry handoff only when this session is a known app-dev project. */
  appDevPreviewSessionId?: string
  trailingActions?: ReactNode
}

export function PreviewPanel({ sessionId, artifacts, activeIndex, modeControlledByTabBar, hideTabBar, compactLayout, appDevPreviewSessionId, trailingActions }: Props) {
  const setActive = useUiStore((s) => s.setActiveArtifact)
  const unreadArtifactKeys = useUiStore((s) => s.previewUnreadArtifactKeys)
  const closeArtifact = useUiStore((s) => s.closeArtifact)
  const [textArtifactStates, setTextArtifactStates] = useState<Record<string, TextArtifactDraftState>>({})
  const [headerToolsHost, setHeaderToolsHost] = useState<HTMLDivElement | null>(null)

  const client = useBladeClient()
  const subscribeCatalog = useCallback((listener: () => void) => client.plugins.subscribeCatalog(listener), [client])
  const catalogScope = useSyncExternalStore(subscribeCatalog, () => client.plugins.getCatalogScope())
  const catalog = useSyncExternalStore(
    subscribeCatalog,
    useCallback(() => client.plugins.getCatalogSnapshot(), [client]),
  )
  const active = artifacts[activeIndex]
  const sessionFile = resolveSessionPreviewFile(active, sessionId)
  const fileSessionId = sessionFile?.sessionId
  const filePath = sessionFile?.path
  useEffect(() => {
    if (fileSessionId && filePath && !catalog && catalogScope === client.plugins.getCatalogScope()) {
      void client.plugins.ensureCatalog().catch(() => {})
    }
  }, [client, catalog, catalogScope, fileSessionId, filePath])
  const unavailablePackages = useMemo(() => catalog?.filter(item => item.file_openers_known === false).map(item => item.name), [catalog])
  const openingOptions = useMemo(() => fileSessionId && filePath
    ? matchingFileOpeners(catalog, fileExtension(filePath) ? filePath : active?.title ?? filePath) : [], [catalog, fileSessionId, filePath, active?.title])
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
    useUiStore.getState().revealRightTab("vibe-preview", appDevPreviewSessionId)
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

  const preview = active ? (
    <PreviewContent
      key={activeArtifactId ?? "active-preview"}
      target={active}
      textState={activeTextState}
      onTextStateChange={handleTextStateChange}
      modeControlledByTabBar={modeControlledByTabBar}
      compactLayout={compactLayout}
      onOpenApplicationPreview={appDevPreviewSessionId ? openApplicationPreview : undefined}
    />
  ) : null

  const singleArtifact = artifacts.length === 1

  return (
    <div className="flex h-full flex-col bg-background">
      <Tabs
        value={activeIndex >= 0 ? String(activeIndex) : ""}
        onValueChange={(value) => handleActivateArtifact(Number(value))}
        className={cn(
          "flex h-[38px] shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-background px-2.5",
          hideTabBar && "hidden",
        )}
      >
        <div className="min-w-0 flex-1 overflow-x-auto">
          {artifacts.length > 0 ? (
            <TabsList className="flex items-center gap-1">
              {artifacts.map((art, i) => {
                const DocIcon = resolveArtifactIcon(art)
                const isTabActive = i === activeIndex
                return (
                  <div key={`${art.key ?? art.title ?? "tab"}-${i}`} className="group relative flex shrink-0">
                    <TabsTrigger
                      value={String(i)}
                      title={tabTitles[i]}
                      className={cn(
                        "preview-doc-tab inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[7px] pr-6 pl-2 text-[12.5px] transition-colors",
                        singleArtifact
                          ? "font-medium text-foreground hover:bg-muted/60"
                          : isTabActive
                            ? "bg-muted font-medium text-foreground"
                            : "font-normal text-muted-foreground hover:bg-muted/55 hover:text-foreground",
                      )}
                    >
                      <DocIcon size={13.5} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="min-w-0 max-w-[160px] truncate">{tabTitles[i]}</span>
                      {unreadArtifactKeys.includes(getArtifactId(art)) ? (
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
                      ) : null}
                    </TabsTrigger>
                    <button
                      type="button"
                      onClick={() => closeArtifactWithState(i)}
                      className="preview-doc-tab-close absolute top-1/2 right-1 flex h-[18px] w-[18px] shrink-0 -translate-y-1/2 items-center justify-center rounded-[5px] text-muted-foreground opacity-0 [@media(hover:none)]:opacity-100 transition-colors hover:bg-foreground/10 hover:text-foreground focus:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
                      aria-label="关闭预览"
                      title="关闭预览"
                    >
                      <X size={11} />
                    </button>
                  </div>
                )
              })}
            </TabsList>
          ) : (
            <div className="px-1.5 text-xs text-muted-foreground">暂无预览</div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <div ref={setHeaderToolsHost} className="flex shrink-0 items-center gap-0.5 empty:hidden" />
          {trailingActions ? (
            <div className="flex shrink-0 items-center gap-0.5">{trailingActions}</div>
          ) : null}
        </div>
      </Tabs>
      <PreviewHeaderToolsContext.Provider value={hideTabBar ? null : headerToolsHost}>
        <div className="relative min-h-0 flex-1">
          <div className="h-full overflow-auto">
            {active ? (
              <ChunkErrorBoundary label="预览">
                <Suspense fallback={<PreviewLoading />}>
                  {sessionFile ? (
                    <FileOpenerSurface key={`${catalogScope}:${sessionFile.sessionId}:${sessionFile.path}`} partial={client.plugins.isCatalogPartial()} unavailablePackages={unavailablePackages} file={sessionFile} options={openingOptions}>
                      {preview}
                    </FileOpenerSurface>
                  ) : preview}
                </Suspense>
              </ChunkErrorBoundary>
            ) : (
              <div className="flex h-full items-center justify-center px-6 text-sm text-muted-foreground">
                <p>暂无预览</p>
              </div>
            )}
          </div>
        </div>
      </PreviewHeaderToolsContext.Provider>
    </div>
  )
}
