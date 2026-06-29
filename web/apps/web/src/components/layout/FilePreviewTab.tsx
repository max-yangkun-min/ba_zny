import { useSessionStore, useUiStore } from "@blade-hq/agent-kit/react"
import { PanelRight } from "lucide-react"
import type { ComponentType } from "react"
import { Suspense, lazy, useState } from "react"
import { WorkspaceFilesPanel } from "../workspace/WorkspaceFilesPanel"

// biome-ignore lint/suspicious/noExplicitAny: ComponentType generic requires any for dynamic module loading
function lazyNamed<TModule extends Record<string, ComponentType<any>>, TName extends keyof TModule>(
  loader: () => Promise<TModule>,
  name: TName,
) {
  return lazy(async () => ({ default: (await loader())[name] }))
}

const PreviewPanel = lazyNamed(() => import("../preview/PreviewPanel"), "PreviewPanel")

export function FilePreviewTab() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const artifacts = useUiStore((state) => state.artifacts)
  const activeIndex = useUiStore((state) => state.activeArtifactIndex)
  const [treePinned, setTreePinned] = useState(false)
  const [treeHovered, setTreeHovered] = useState(false)

  return (
    <div className="relative flex h-full min-h-0">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" style={treePinned ? undefined : { marginRight: 32 }}>
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
              加载预览面板中...
            </div>
          }
        >
          <PreviewPanel artifacts={artifacts} activeIndex={activeIndex} />
        </Suspense>
      </div>

      {activeSessionId && (
        <div
          className={
            treePinned
              ? "flex w-[240px] shrink-0 flex-col border-l border-[hsl(var(--border))] bg-[hsl(var(--card))]"
              : `absolute bottom-0 right-0 top-0 z-[4] w-[272px] transition-transform duration-150 ease-out ${treeHovered ? "bg-[hsl(var(--card))]" : ""}`
          }
          style={
            treePinned
              ? undefined
              : { transform: "translateX(240px)" }
          }
          onMouseEnter={(e) => {
            if (!treePinned) {
              setTreeHovered(true)
              e.currentTarget.style.transform = "translateX(0)"
              e.currentTarget.style.filter = "drop-shadow(-8px 0 24px rgba(15,23,42,.18))"
            }
          }}
          onMouseLeave={(e) => {
            if (!treePinned) {
              setTreeHovered(false)
              e.currentTarget.style.transform = "translateX(240px)"
              e.currentTarget.style.filter = ""
            }
          }}
        >
          {!treePinned && !treeHovered && (
            <div
              className="absolute left-0 top-[10px] flex min-h-[72px] w-8 items-center justify-center rounded-l-lg border border-r-0 border-[hsl(var(--border))] bg-[hsl(var(--card))]/94 text-[11px] font-medium text-[hsl(var(--muted-foreground))] shadow-[-8px_8px_24px_rgba(15,23,42,.08)]"
              style={{ writingMode: "vertical-rl", letterSpacing: "0.08em" }}
            >
              项目文件
            </div>
          )}
          <div
            className={
              treePinned
                ? "flex h-full flex-col"
                : `${treeHovered ? "" : "ml-8"} flex h-full flex-col border-l border-[hsl(var(--border))] bg-[hsl(var(--card))]`
            }
          >
            <div className="flex shrink-0 items-center justify-between border-b border-[hsl(var(--border-light,var(--border)))] px-3 py-1.5">
              <span className="text-[11px] font-medium text-[hsl(var(--muted-foreground))]">
                项目文件
              </span>
              <button
                type="button"
                onClick={() => setTreePinned((v) => !v)}
                className={`grid h-6 w-6 place-items-center rounded-md transition-colors ${
                  treePinned
                    ? "bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]"
                    : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                }`}
                title={treePinned ? "取消固定" : "固定文件树"}
              >
                <PanelRight size={13} />
              </button>
            </div>
            <WorkspaceFilesPanel
              sessionId={activeSessionId}
              className="min-h-0 flex-1 px-2 py-1"
              treeContainerClassName="min-h-0 flex-1 overflow-y-auto"
              title=""
              rootPath="."
            />
          </div>
        </div>
      )}
    </div>
  )
}
