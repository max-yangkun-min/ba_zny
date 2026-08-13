import { ArrowUpRight, ChevronDown, Globe } from "lucide-react"
import { useEffect, useState } from "react"
import type { FinalArtifact } from "../../schemas/projection"
import { DeliveryCard } from "./FileDeliveryCards"
import { isLoopbackUrl, openInSandboxBrowser } from "../../lib/sandbox-browser-link"
import { trackSessionEvent, trackSessionEventOnce } from "../../lib/analytics"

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

function LinkCard({
  url,
  label,
  sessionId,
  assistantEntryId,
  artifactIndex,
}: {
  url: string
  label: string
  sessionId: string
  assistantEntryId: string
  artifactIndex: number
}) {
  const host = hostOf(url)
  const local = isLoopbackUrl(url)
  const content = (
    <>
      <span className="flex h-5 w-5 shrink-0 items-center justify-center text-[hsl(var(--primary))]">
        <Globe size={15} aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-medium leading-5">{label || host}</span>
      </span>
      <ArrowUpRight
        size={13}
        className="absolute right-2 shrink-0 text-[hsl(var(--muted-foreground))] opacity-0 transition-[opacity,transform] group-hover/link:translate-x-0.5 group-hover/link:opacity-100 group-focus-visible/link:opacity-100"
        aria-hidden="true"
      />
    </>
  )

  if (local) {
    return (
      <button
        type="button"
        onClick={() => {
          trackSessionEventOnce(
            `artifact-opened:${sessionId}:${assistantEntryId}:${artifactIndex}`,
            "artifact_opened",
            sessionId,
            {
              assistant_entry_id: assistantEntryId,
              artifact_index: artifactIndex,
              artifact_kind: "link",
            },
          )
          void openInSandboxBrowser(sessionId, url)
        }}
        data-artifact-kind="website"
        className="group/link relative flex w-full max-w-full items-center gap-1.5 self-start rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] py-1.5 pl-2 pr-2.5 text-left text-[hsl(var(--card-foreground))] shadow-sm transition-colors hover:border-[hsl(var(--primary)/0.45)] hover:bg-[hsl(var(--accent)/0.45)] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
        title={`${label || host}\n${url}`}
      >
        {content}
      </button>
    )
  }

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={() =>
        trackSessionEventOnce(
          `artifact-opened:${sessionId}:${assistantEntryId}:${artifactIndex}`,
          "artifact_opened",
          sessionId,
          {
            assistant_entry_id: assistantEntryId,
            artifact_index: artifactIndex,
            artifact_kind: "link",
          },
        )
      }
      data-artifact-kind="website"
      className="group/link relative flex w-full max-w-full items-center gap-1.5 self-start rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] py-1.5 pl-2 pr-2.5 text-[hsl(var(--card-foreground))] shadow-sm transition-colors hover:border-[hsl(var(--primary)/0.45)] hover:bg-[hsl(var(--accent)/0.45)] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
      title={`${label || host}\n${url}`}
    >
      {content}
    </a>
  )
}

/** 会话小结里的产物卡片：本轮交付的文件和网址，点击直接打开。 */
export function FinalArtifactCards({
  artifacts,
  sessionId,
  assistantEntryId,
}: {
  artifacts: FinalArtifact[]
  sessionId: string
  assistantEntryId: string
}) {
  const [expanded, setExpanded] = useState(false)
  const hasMore = artifacts.length > 3
  const visibleArtifacts = expanded ? artifacts : artifacts.slice(0, 3)
  const columnCount = Math.min(artifacts.length, 3)
  const gridWidth = columnCount * 180 + Math.max(0, columnCount - 1) * 6

  useEffect(() => {
    const visibleCount = expanded ? artifacts.length : Math.min(artifacts.length, 3)
    for (let artifactIndex = 0; artifactIndex < visibleCount; artifactIndex += 1) {
      const artifact = artifacts[artifactIndex]
      if (!artifact) continue
      trackSessionEventOnce(
        `final-artifact-shown:${sessionId}:${assistantEntryId}:${artifactIndex}`,
        "final_artifacts_shown",
        sessionId,
        {
          assistant_entry_id: assistantEntryId,
          artifact_index: artifactIndex,
          artifact_kind: artifact.kind,
        },
      )
    }
  }, [artifacts, assistantEntryId, expanded, sessionId])

  if (artifacts.length === 0) return null

  return (
    <div className="flex max-w-full flex-col gap-1.5">
      <div
        style={{
          width: `min(100%, ${gridWidth}px)`,
          gridTemplateColumns: `repeat(${columnCount}, minmax(0, 1fr))`,
        }}
        className={
          expanded && hasMore
            ? "grid max-h-[144px] max-w-full gap-1.5 overflow-y-auto pr-1"
            : "grid max-w-full gap-1.5"
        }
      >
        {visibleArtifacts.map((artifact, artifactIndex) =>
          artifact.kind === "link" ? (
            <LinkCard
              key={`${artifact.kind}:${artifactIndex}`}
              url={artifact.target}
              label={artifact.label}
              sessionId={sessionId}
              assistantEntryId={assistantEntryId}
              artifactIndex={artifactIndex}
            />
          ) : (
            <DeliveryCard
              key={`${artifact.kind}:${artifactIndex}`}
              path={artifact.target}
              name={basename(artifact.target)}
              displayName={artifact.label || undefined}
              sessionId={sessionId}
              compact
              onOpen={() =>
                trackSessionEventOnce(
                  `artifact-opened:${sessionId}:${assistantEntryId}:${artifactIndex}`,
                  "artifact_opened",
                  sessionId,
                  {
                    assistant_entry_id: assistantEntryId,
                    artifact_index: artifactIndex,
                    artifact_kind: "file",
                  },
                )
              }
              onDownloadStarted={() =>
                trackSessionEvent("artifact_download_started", sessionId, {
                  assistant_entry_id: assistantEntryId,
                  artifact_index: artifactIndex,
                  artifact_kind: "file",
                })
              }
              onDownloadSucceeded={() =>
                trackSessionEvent("artifact_download_succeeded", sessionId, {
                  assistant_entry_id: assistantEntryId,
                  artifact_index: artifactIndex,
                  artifact_kind: "file",
                })
              }
            />
          ),
        )}
      </div>
      {hasMore ? (
        <button
          type="button"
          onClick={() => setExpanded((current) => !current)}
          className="flex w-fit items-center gap-0.5 text-[11px] leading-4 text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
          aria-expanded={expanded}
        >
          <span>{expanded ? "收起" : `展开 ${artifacts.length - 3} 个`}</span>
          <ChevronDown
            size={13}
            className={expanded ? "rotate-180 transition-transform" : "transition-transform"}
            aria-hidden="true"
          />
        </button>
      ) : null}
    </div>
  )
}
