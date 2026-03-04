import { useUiStore } from "@agent/core"
import { PreviewPanel } from "../preview/PreviewPanel"

export function RightPanel() {
  const previewTarget = useUiStore((s) => s.previewTarget)

  if (!previewTarget) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        <p>No preview</p>
      </div>
    )
  }

  return <PreviewPanel target={previewTarget} />
}
