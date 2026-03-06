import { useUiStore } from "@agent/core"
import { PreviewPanel } from "../preview/PreviewPanel"

export function RightPanel() {
  const artifacts = useUiStore((s) => s.artifacts)
  const activeIndex = useUiStore((s) => s.activeArtifactIndex)
  const target = artifacts[activeIndex] ?? null

  if (!target) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        <p>No preview</p>
      </div>
    )
  }

  return <PreviewPanel artifacts={artifacts} activeIndex={activeIndex} />
}
