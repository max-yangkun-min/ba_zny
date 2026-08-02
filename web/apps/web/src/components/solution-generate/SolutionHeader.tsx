import { Upload } from "lucide-react"
import { useState } from "react"
import { SolutionPublishDialog } from "./SolutionPublishDialog"

type SolutionHeaderProps = {
  sessionId: string
}

export function SolutionHeader({ sessionId }: SolutionHeaderProps) {
  const [showPublish, setShowPublish] = useState(false)

  return (
    <>
      <header className="border-b border-[hsl(var(--border))] px-6 py-4">
        <div className="flex items-center justify-between">
          <div className="flex flex-col gap-0.5">
            <h1 className="text-sm font-semibold">制作 SOLUTION</h1>
            <p className="text-xs text-[hsl(var(--muted-foreground))]">
              会话ID: {sessionId}
            </p>
          </div>
          <div>
            <button
              type="button"
              onClick={() => setShowPublish(true)}
              className="flex items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
            >
              <Upload size={12} />
              发布
            </button>
          </div>
        </div>
      </header>
      {showPublish && (
        <SolutionPublishDialog sessionId={sessionId} onClose={() => setShowPublish(false)} />
      )}
    </>
  )
}
