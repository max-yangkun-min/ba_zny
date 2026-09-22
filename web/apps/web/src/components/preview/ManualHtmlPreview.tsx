import { useState, type ReactNode } from "react"
import { useSessionStore, type PreviewTarget } from "@/agent"

export function isHtmlFilePreview(target: PreviewTarget): boolean {
  return target.type === "html" || target.type === "resource-file"
}

/** Keep the currently viewed document until the user chooses to reload it. */
export function ManualHtmlPreview({ target, children }: {
  target: PreviewTarget
  children: (displayed: PreviewTarget) => ReactNode
}) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  return <PreviewSnapshot key={`${target.bridgeSessionId ?? activeSessionId ?? ""}:${target.key ?? target.title}`} target={target}>
    {children}
  </PreviewSnapshot>
}

function PreviewSnapshot({ target, children }: {
  target: PreviewTarget
  children: (displayed: PreviewTarget) => ReactNode
}) {
  const [snapshot, setSnapshot] = useState(() => ({ target, revision: target.revision }))
  const hasUpdate = target.type !== snapshot.target.type
    || target.content !== snapshot.target.content
    || target.revision !== snapshot.target.revision
  return <div className="flex h-full flex-col">
    <div className="flex shrink-0 items-center justify-end gap-3 border-b px-3 py-2">
      {hasUpdate && <output className="text-sm text-[hsl(var(--foreground))]">文件有更新</output>}
      <button type="button" onClick={() => setSnapshot({ target, revision: Date.now() })}
        className="rounded-md bg-[hsl(var(--primary))] px-3 py-1 text-sm text-[hsl(var(--primary-foreground))]">
        刷新
      </button>
    </div>
    <div className="min-h-0 flex-1">
      {children({ ...snapshot.target, revision: snapshot.revision })}
    </div>
  </div>
}
