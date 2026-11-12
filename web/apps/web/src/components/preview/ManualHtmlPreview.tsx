import { RotateCw } from "lucide-react"
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { useSessionStore, type PreviewTarget } from "@/agent"
import { usePreviewHeaderToolsHost } from "./preview-header-slot"

export interface ManualPreviewRefreshHandle {
  hasUpdate: boolean
  refresh: () => void
  claim: () => () => void
}

const ManualPreviewRefreshContext = createContext<ManualPreviewRefreshHandle | null>(null)

export function useManualPreviewRefresh() {
  return useContext(ManualPreviewRefreshContext)
}

export function isHtmlFilePreview(target: PreviewTarget): boolean {
  return target.type === "html" || target.type === "resource-file"
}

export function ManualHtmlPreview({ target, children }: {
  target: PreviewTarget
  children: (displayed: PreviewTarget) => ReactNode
}) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  return (
    <PreviewSnapshot
      key={`${target.bridgeSessionId ?? activeSessionId ?? ""}:${target.key ?? target.title}`}
      target={target}
    >
      {children}
    </PreviewSnapshot>
  )
}

function PreviewSnapshot({ target, children }: {
  target: PreviewTarget
  children: (displayed: PreviewTarget) => ReactNode
}) {
  const [snapshot, setSnapshot] = useState(() => ({ target, revision: target.revision }))
  const [claimCount, setClaimCount] = useState(0)
  const headerToolsHost = usePreviewHeaderToolsHost()

  const hasUpdate =
    target.type !== snapshot.target.type ||
    target.content !== snapshot.target.content ||
    target.revision !== snapshot.target.revision

  const refresh = useCallback(() => {
    setSnapshot({ target, revision: Date.now() })
  }, [target])

  const claim = useCallback(() => {
    setClaimCount((count) => count + 1)
    return () => {
      setClaimCount((count) => Math.max(0, count - 1))
    }
  }, [])

  const contextValue = useMemo<ManualPreviewRefreshHandle>(
    () => ({ hasUpdate, refresh, claim }),
    [hasUpdate, refresh, claim],
  )

  const hosted = Boolean(headerToolsHost)
  const fallbackControls = (
    <>
      {hasUpdate ? (
        <output className="inline-flex h-6 items-center rounded-full bg-primary/10 px-2 text-[11px] font-medium text-primary">
          文件有更新
        </output>
      ) : null}
      <button
        type="button"
        onClick={refresh}
        title={hasUpdate ? "文件有更新，点击刷新预览" : "刷新预览"}
        aria-label="刷新"
        className={
          hosted
            ? `grid h-7 w-7 place-items-center rounded-[7px] transition-colors ${
                hasUpdate
                  ? "bg-primary/12 text-primary hover:bg-primary/18"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`
            : `inline-flex h-7 items-center gap-1 rounded-[7px] px-2 text-xs transition-colors ${
                hasUpdate
                  ? "bg-primary/12 font-medium text-primary hover:bg-primary/18"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`
        }
      >
        <RotateCw size={13.5} aria-hidden="true" />
        <span className={hosted ? "sr-only" : undefined}>刷新</span>
      </button>
    </>
  )

  return (
    <ManualPreviewRefreshContext.Provider value={contextValue}>
      <div className="flex h-full flex-col">
        {claimCount === 0 ? (
          headerToolsHost ? (
            createPortal(fallbackControls, headerToolsHost)
          ) : (
            <div className="flex h-9 shrink-0 items-center justify-end gap-1.5 border-b border-border/70 px-2.5">
              {fallbackControls}
            </div>
          )
        ) : null}
        <div className="min-h-0 flex-1">
          {children({ ...snapshot.target, revision: snapshot.revision })}
        </div>
      </div>
    </ManualPreviewRefreshContext.Provider>
  )
}
