import { ArrowUpRight, Globe } from "lucide-react"
import type { FinalArtifact } from "../../schemas/projection"
import { DeliveryCard } from "./FileDeliveryCards"

function basename(path: string): string {
  return path.split("/").filter(Boolean).pop() || path
}

function hostOf(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.host || url
  } catch {
    return url
  }
}

function LinkCard({ url, label }: { url: string; label: string }) {
  const host = hostOf(url)

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="group/link flex w-[320px] max-w-full items-center gap-3 self-start rounded-[14px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-[15px] py-[13px] transition-colors duration-150 hover:border-[hsl(var(--primary)/0.3)] hover:bg-[hsl(var(--muted)/0.6)] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
      title={url}
    >
      <span className="flex h-[42px] w-[42px] shrink-0 items-center justify-center rounded-[11px] bg-gradient-to-br from-[hsl(var(--primary))/0.1] to-[hsl(var(--primary))/0.2] text-[hsl(var(--primary))]">
        <Globe size={22} aria-hidden="true" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-[15px] font-semibold text-[hsl(var(--foreground))]">
          {label || host}
        </span>
        <span className="truncate text-[12.5px] text-[hsl(var(--muted-foreground))]">{host}</span>
      </span>
      <ArrowUpRight
        size={16}
        className="shrink-0 text-[hsl(var(--muted-foreground))] transition-transform group-hover/link:translate-x-0.5"
        aria-hidden="true"
      />
    </a>
  )
}

/** 会话小结里的产物卡片：本轮交付的文件和网址，点击直接打开。 */
export function FinalArtifactCards({
  artifacts,
  sessionId,
}: {
  artifacts: FinalArtifact[]
  sessionId: string
}) {
  if (artifacts.length === 0) return null

  return (
    <div className="flex flex-col gap-2">
      {artifacts.map((artifact) =>
        artifact.kind === "link" ? (
          <LinkCard key={artifact.target} url={artifact.target} label={artifact.label} />
        ) : (
          <DeliveryCard
            key={artifact.target}
            path={artifact.target}
            name={basename(artifact.target)}
            sessionId={sessionId}
            description={artifact.label}
          />
        ),
      )}
    </div>
  )
}
