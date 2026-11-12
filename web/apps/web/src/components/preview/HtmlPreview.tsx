import {
  buildHtmlElementSelectionContext,
  getAuthedUrl,
  useSessionStore,
  useUiBridgeStore,
} from "@/agent"
import { useResourceIframeBridge } from "@/agent/lib/use-resource-iframe-bridge"
import { Code, Crosshair, Eye, ExternalLink, RotateCw, X } from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { toast } from "sonner"
import { BRIDGE_SCRIPT_BODY, injectHtmlSelectionBridge } from "./html-selection-script"
import { isViteAppEntryHtml } from "./html-app-entry"
import { useManualPreviewRefresh } from "./ManualHtmlPreview"
import { usePreviewHeaderToolsHost } from "./preview-header-slot"

interface Props {
  content: string
  revision?: number
  bridgeSessionId?: string
  filePath?: string
  fileKey?: string
  title?: string
  modeControlledByTabBar?: boolean
  onOpenApplicationPreview?: () => void
}

function buildRequestId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `html-select-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function getFileKey(filePath: string | undefined, title: string | undefined) {
  return filePath?.trim() || title?.trim() || "未命名 HTML"
}

function isHtmlSelectionMessage(value: unknown): value is {
  __bladeHtmlPreview: true
  type: string
  requestId?: string
  fileKey?: string
  payload?: unknown
} {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __bladeHtmlPreview?: unknown }).__bladeHtmlPreview === true &&
    typeof (value as { type?: unknown }).type === "string"
  )
}

function buildServeUrl(sessionId: string, filePath: string): string {
  const segments = filePath.split("/").map((s) => encodeURIComponent(s)).join("/").replace(/^\//, "%2F")
  return getAuthedUrl(`/api/sessions/${sessionId}/serve/${segments}`)
}

function injectBridgeViaContentWindow(
  iframe: HTMLIFrameElement,
  fileKey: string,
): boolean {
  try {
    const doc = iframe.contentWindow?.document
    if (!doc) return false
    const metaScript = doc.createElement("script")
    metaScript.textContent = `window.__bladeHtmlSelectionMeta=${JSON.stringify({ fileKey }).replace(/<\//g, "<\\/")};`
    doc.documentElement.appendChild(metaScript)
    const bridgeScript = doc.createElement("script")
    bridgeScript.textContent = BRIDGE_SCRIPT_BODY
    doc.documentElement.appendChild(bridgeScript)
    return true
  } catch {
    return false
  }
}

export function HtmlPreview({
  content,
  revision,
  bridgeSessionId,
  filePath,
  fileKey: explicitFileKey,
  title,
  modeControlledByTabBar = false,
  onOpenApplicationPreview,
}: Props) {
  const [showSource, setShowSource] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [iframeReady, setIframeReady] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const requestIdRef = useRef<string | null>(null)
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const addPendingContext = useUiBridgeStore((state) => state.addPendingContext)
  const manualRefresh = useManualPreviewRefresh()
  const headerToolsHost = usePreviewHeaderToolsHost()
  const fileKey = getFileKey(explicitFileKey ?? filePath, title)
  const requiresVitePreview = Boolean(onOpenApplicationPreview && isViteAppEntryHtml(filePath, content))

  useLayoutEffect(() => manualRefresh?.claim(), [manualRefresh?.claim])

  const contentRevision = revision ?? content.length

  const serveUrl = useMemo(() => {
    if (!activeSessionId || !filePath?.trim()) return null
    const base = buildServeUrl(activeSessionId, filePath)
    const sep = base.includes("?") ? "&" : "?"
    return `${base}${sep}_r=${contentRevision}`
  }, [activeSessionId, filePath, contentRevision])

  const resourceBridge = useResourceIframeBridge({
    iframeRef,
    sessionId: bridgeSessionId ?? (filePath ? activeSessionId ?? undefined : undefined),
    ui: { target: "preview", height: 240, title, resourceHTML: content },
    resourceUri: serveUrl ?? undefined,
  })

  const srcDocHtml = useMemo(
    () => (serveUrl ? null : injectHtmlSelectionBridge(content, { fileKey })),
    [serveUrl, content, fileKey],
  )

  const postToIframe = useCallback(
    (type: "html-select-start" | "html-select-cancel", requestId: string) => {
      iframeRef.current?.contentWindow?.postMessage(
        {
          __bladeHtmlPreview: true,
          type,
          requestId,
          fileKey,
        },
        "*",
      )
    },
    [fileKey],
  )

  const cancelSelection = useCallback(() => {
    const requestId = requestIdRef.current ?? buildRequestId()
    postToIframe("html-select-cancel", requestId)
    requestIdRef.current = null
    setSelecting(false)
  }, [postToIframe])

  const startSelection = useCallback(() => {
    if (!activeSessionId) {
      toast.error("当前没有可发送的会话")
      return
    }
    const requestId = buildRequestId()
    requestIdRef.current = requestId
    setSelecting(true)
    postToIframe("html-select-start", requestId)
  }, [activeSessionId, postToIframe])

  useEffect(() => {
    const listener = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return
      if (!isHtmlSelectionMessage(event.data)) return
      if (event.data.fileKey !== fileKey) return
      if (event.data.type === "html-select-ready") {
        setIframeReady(true)
        return
      }
      if (event.data.type === "html-select-cancelled") {
        if (event.data.requestId === requestIdRef.current) {
          requestIdRef.current = null
          setSelecting(false)
        }
        return
      }
      if (event.data.type !== "html-element-selected") return
      if (event.data.requestId !== requestIdRef.current) return
      if (!activeSessionId) return
      const result = buildHtmlElementSelectionContext({
        filePath: fileKey,
        fileName: title,
        title,
        html: content,
        selection: event.data.payload as never,
      })
      addPendingContext(activeSessionId, {
        label: result.label,
        content: result.content,
        imageUrl: result.imageUrl,
      })
      requestIdRef.current = null
      setSelecting(false)
      if (result.context.screenshot?.included) {
        toast.success("HTML 内容和截图已加入上下文，可以输入修改意见")
      } else if (result.context.screenshot?.included === false) {
        toast.warning("HTML 内容已加入上下文，截图未生成，将使用文本定位")
      } else {
        toast.success("HTML 内容已加入上下文，可以输入修改意见")
      }
    }
    window.addEventListener("message", listener)
    return () => window.removeEventListener("message", listener)
  }, [activeSessionId, addPendingContext, content, fileKey, title])

  useEffect(() => {
    cancelSelection()
    setIframeReady(false)
  }, [cancelSelection])

  useEffect(() => {
    if (showSource && selecting) {
      cancelSelection()
    }
  }, [cancelSelection, selecting, showSource])

  const handleIframeLoad = useCallback(() => {
    if (serveUrl && iframeRef.current) {
      injectBridgeViaContentWindow(iframeRef.current, fileKey)
    }
    setIframeReady(true)
    if (selecting && requestIdRef.current) {
      postToIframe("html-select-start", requestIdRef.current)
    }
  }, [fileKey, postToIframe, selecting, serveUrl])

  const openInNewWindow = () => {
    if (serveUrl) {
      window.open(serveUrl, "_blank", "noopener,noreferrer")
      return
    }
    const blob = new Blob([content], { type: "text/html" })
    const url = URL.createObjectURL(blob)
    window.open(url, "_blank", "noopener,noreferrer")
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const iframeSandbox = serveUrl
    ? "allow-scripts allow-forms allow-same-origin allow-popups"
    : "allow-scripts allow-forms"

  const hosted = Boolean(headerToolsHost)
  const viewingSource = !modeControlledByTabBar && showSource
  const iconBtnClass =
    "grid h-7 w-7 place-items-center rounded-[7px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"

  const hostedTools = (
    <>
      {!modeControlledByTabBar ? (
        <div className="mr-1 inline-flex items-center gap-0.5 rounded-[8px] bg-muted/65 p-0.5">
          <button
            type="button"
            onClick={() => setShowSource(false)}
            className={`inline-flex h-6 items-center gap-1 rounded-[6px] px-2 text-[11.5px] transition-colors ${
              !showSource
                ? "bg-background font-medium text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Eye size={12} aria-hidden="true" />
            渲染
          </button>
          <button
            type="button"
            onClick={() => setShowSource(true)}
            className={`inline-flex h-6 items-center gap-1 rounded-[6px] px-2 text-[11.5px] transition-colors ${
              showSource
                ? "bg-background font-medium text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Code size={12} aria-hidden="true" />
            原文
          </button>
        </div>
      ) : null}
      {!viewingSource && !requiresVitePreview ? (
        selecting ? (
          <button
            type="button"
            onClick={cancelSelection}
            title="点击预览中的内容加入上下文，按 Esc 或再次点击取消"
            aria-label="取消选择"
            className="inline-flex h-7 items-center gap-1 rounded-[7px] bg-primary/12 px-2 text-xs font-medium text-primary transition-colors hover:bg-primary/18"
          >
            <X size={13} aria-hidden="true" />
            <span>取消选择</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={startSelection}
            disabled={!iframeReady || !activeSessionId}
            title={
              !activeSessionId
                ? "当前没有可发送的会话"
                : iframeReady
                  ? "选择界面内容加入对话上下文"
                  : "预览加载完成后可选择界面内容"
            }
            aria-label="选择界面内容"
            className={iconBtnClass}
          >
            <Crosshair size={14} aria-hidden="true" />
            <span className="sr-only">选择界面内容</span>
          </button>
        )
      ) : null}
      {manualRefresh ? (
        <>
          {manualRefresh.hasUpdate ? (
            <output className="inline-flex h-6 items-center rounded-full bg-primary/10 px-2 text-[11px] font-medium text-primary">
              文件有更新
            </output>
          ) : null}
          <button
            type="button"
            onClick={manualRefresh.refresh}
            title={manualRefresh.hasUpdate ? "文件有更新，点击刷新预览" : "刷新预览"}
            aria-label="刷新"
            className={
              manualRefresh.hasUpdate
                ? "grid h-7 w-7 place-items-center rounded-[7px] bg-primary/12 text-primary transition-colors hover:bg-primary/18"
                : iconBtnClass
            }
          >
            <RotateCw size={13.5} aria-hidden="true" />
            <span className="sr-only">刷新</span>
          </button>
        </>
      ) : null}
      {!requiresVitePreview ? (
        <button
          type="button"
          onClick={openInNewWindow}
          title="在新窗口打开"
          aria-label="新窗口"
          className={iconBtnClass}
        >
          <ExternalLink size={14} aria-hidden="true" />
          <span className="sr-only">新窗口</span>
        </button>
      ) : null}
    </>
  )

  return (
    <div className="flex h-full flex-col">
      {hosted && headerToolsHost ? (
        createPortal(hostedTools, headerToolsHost)
      ) : (
        <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border/70 px-2.5">
          {!modeControlledByTabBar ? (
            <>
              <button
                type="button"
                onClick={() => setShowSource(false)}
                className={`inline-flex h-7 items-center gap-1 rounded-[7px] px-2 text-xs transition-colors ${
                  !showSource
                    ? "bg-muted font-medium text-foreground"
                    : "text-muted-foreground hover:bg-muted/55 hover:text-foreground"
                }`}
              >
                <Eye size={12} aria-hidden="true" />
                渲染
              </button>
              <button
                type="button"
                onClick={() => setShowSource(true)}
                className={`inline-flex h-7 items-center gap-1 rounded-[7px] px-2 text-xs transition-colors ${
                  showSource
                    ? "bg-muted font-medium text-foreground"
                    : "text-muted-foreground hover:bg-muted/55 hover:text-foreground"
                }`}
              >
                <Code size={12} aria-hidden="true" />
                原文
              </button>
            </>
          ) : null}
          {!viewingSource && !requiresVitePreview ? (
            selecting ? (
              <button
                type="button"
                onClick={cancelSelection}
                className="inline-flex h-7 items-center gap-1 rounded-[7px] bg-primary/12 px-2 text-xs font-medium text-primary transition-colors hover:bg-primary/18"
              >
                <X size={12} aria-hidden="true" />
                取消选择
              </button>
            ) : (
              <button
                type="button"
                onClick={startSelection}
                disabled={!iframeReady || !activeSessionId}
                title={
                  !activeSessionId
                    ? "当前没有可发送的会话"
                    : iframeReady
                      ? "点击后在预览中选择要调整的内容"
                      : "预览加载完成后可选择界面内容"
                }
                className="inline-flex h-7 items-center gap-1 rounded-[7px] px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Crosshair size={12} aria-hidden="true" />
                选择界面内容
              </button>
            )
          ) : null}
          {selecting ? (
            <span className="text-[11px] text-primary">点击预览中的内容，按 Esc 取消</span>
          ) : null}
          <div className="flex-1" />
          {manualRefresh ? (
            <>
              {manualRefresh.hasUpdate ? (
                <output className="inline-flex h-6 items-center rounded-full bg-primary/10 px-2 text-[11px] font-medium text-primary">
                  文件有更新
                </output>
              ) : null}
              <button
                type="button"
                onClick={manualRefresh.refresh}
                className={`inline-flex h-7 items-center gap-1 rounded-[7px] px-2 text-xs transition-colors ${
                  manualRefresh.hasUpdate
                    ? "bg-primary/12 font-medium text-primary hover:bg-primary/18"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                <RotateCw size={12} aria-hidden="true" />
                刷新
              </button>
            </>
          ) : null}
          {!requiresVitePreview ? (
            <button
              type="button"
              onClick={openInNewWindow}
              className="inline-flex h-7 items-center gap-1 rounded-[7px] px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <ExternalLink size={12} aria-hidden="true" />
              新窗口
            </button>
          ) : null}
        </div>
      )}
      <div className="min-h-0 flex-1">
        {viewingSource ? (
          <pre className="h-full overflow-auto p-4 text-xs text-foreground">
            <code>{content}</code>
          </pre>
        ) : requiresVitePreview ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-sm font-medium text-foreground">请在运行预览中查看页面</p>
            <p className="max-w-md text-xs leading-5 text-muted-foreground">
              此文件是应用入口页面，请打开运行预览查看完整效果。
            </p>
            <button
              type="button"
              onClick={onOpenApplicationPreview}
              className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              打开运行预览
            </button>
          </div>
        ) : (
          <iframe
            ref={iframeRef}
            src={serveUrl ?? undefined}
            srcDoc={srcDocHtml ?? undefined}
            title="HTML 预览"
            className="h-full w-full border-0"
            sandbox={iframeSandbox}
            onLoad={() => {
              handleIframeLoad()
              resourceBridge.onLoad()
            }}
          />
        )}
      </div>
    </div>
  )
}
