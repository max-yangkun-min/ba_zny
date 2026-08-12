import type { FinalArtifact, PostChatFollowup } from "@blade-hq/agent-client"
import { ArrowRight, ArrowUpRight, ChevronDown, Download, File, Film, Globe, Sparkles } from "lucide-react"
import { useState } from "react"
import { useBladeClient } from "../context"

function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path
}

function isVideo(path: string): boolean {
  return /\.(?:mp4|mov|webm|mkv|avi|m4v)$/i.test(path)
}

function ArtifactCard({ artifact, sessionId }: { artifact: FinalArtifact; sessionId?: string }) {
  const client = useBladeClient()
  const name = artifact.label || basename(artifact.target)

  if (artifact.kind === "link") {
    return (
      <a
        href={artifact.target}
        target="_blank"
        rel="noopener noreferrer"
        title={`${name}\n${artifact.target}`}
        className="group relative flex min-w-0 items-center gap-1.5 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1.5 text-xs text-[hsl(var(--card-foreground))] hover:bg-[hsl(var(--accent))]"
      >
        <Globe size={15} className="shrink-0 text-[hsl(var(--primary))]" />
        <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
        <ArrowUpRight size={13} className="absolute right-2 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" />
      </a>
    )
  }

  const Icon = isVideo(artifact.target) ? Film : File
  return (
    <button
      type="button"
      disabled={!sessionId}
      onClick={() => {
        if (sessionId) void client.sessions.downloadFile(sessionId, artifact.target, basename(artifact.target))
      }}
      title={name}
      aria-label={`下载 ${name}`}
      className="group relative flex min-w-0 items-center gap-1.5 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1.5 text-left text-xs text-[hsl(var(--card-foreground))] hover:bg-[hsl(var(--accent))] disabled:opacity-60"
    >
      <Icon size={15} className="shrink-0 text-[hsl(var(--primary))]" />
      <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
      <Download size={13} className="absolute right-2 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" />
    </button>
  )
}

export function PostChatFollowupBlock({
  followup,
  sessionId,
  onSuggestion,
}: {
  followup: PostChatFollowup
  sessionId?: string
  onSuggestion?: (value: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const artifacts = followup.final_artifacts ?? []
  const visibleArtifacts = expanded ? artifacts : artifacts.slice(0, 3)
  if (!followup.recaption && artifacts.length === 0 && followup.suggestions.length === 0) return null

  return (
    <div className="mt-3 flex w-fit max-w-full flex-col gap-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.28)] p-3 sm:max-w-[680px]">
      {followup.recaption || artifacts.length > 0 ? (
        <section aria-label="本轮小结" className="flex flex-col gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[hsl(var(--muted-foreground))]">
            <Sparkles size={14} />
            本轮小结
          </div>
          {followup.recaption ? <p className="text-[13px] leading-5">{followup.recaption}</p> : null}
          {artifacts.length > 0 ? (
            <>
              <div className="grid max-w-full grid-cols-3 gap-1.5">
                {visibleArtifacts.map((artifact) => (
                  <ArtifactCard key={artifact.target} artifact={artifact} sessionId={sessionId} />
                ))}
              </div>
              {artifacts.length > 3 ? (
                <button
                  type="button"
                  onClick={() => setExpanded((value) => !value)}
                  aria-expanded={expanded}
                  className="flex w-fit items-center gap-0.5 text-[11px] text-[hsl(var(--muted-foreground))]"
                >
                  {expanded ? "收起" : `展开 ${artifacts.length - 3} 个`}
                  <ChevronDown size={13} className={expanded ? "rotate-180" : undefined} />
                </button>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}
      {followup.suggestions.length > 0 ? (
        <section aria-label="下一步建议" className="flex flex-col gap-1.5">
          <div className="text-xs font-medium text-[hsl(var(--muted-foreground))]">下一步可以</div>
          {followup.suggestions.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              onClick={() => onSuggestion?.(suggestion)}
              className="group flex items-center gap-2 rounded-xl bg-[hsl(var(--muted)/0.62)] px-3 py-2 text-left text-[13px]"
            >
              <span>{suggestion}</span>
              <ArrowRight size={14} className="ml-auto shrink-0" />
            </button>
          ))}
        </section>
      ) : null}
    </div>
  )
}
