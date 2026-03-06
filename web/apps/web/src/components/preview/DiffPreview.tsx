import { diffLines } from "diff"
import { cn } from "../../lib/utils"

interface Props {
  oldContent: string
  newContent: string
  title?: string
}

export function DiffPreview({ oldContent, newContent, title }: Props) {
  const changes = diffLines(oldContent, newContent)

  return (
    <div className="p-3">
      {title && (
        <div className="mb-2 text-xs font-mono text-[hsl(var(--muted-foreground))]">{title}</div>
      )}
      <pre className="overflow-x-auto rounded bg-[hsl(var(--muted))] p-3 font-mono text-xs leading-5">
        {changes.map((part, i) => {
          const prefix = part.added ? "+ " : part.removed ? "- " : "  "
          return (
            <span
              key={i}
              className={cn(
                part.added && "bg-emerald-500/15 text-emerald-400",
                part.removed && "bg-red-500/15 text-red-400",
              )}
            >
              {part.value
                .split("\n")
                .filter((line, idx, arr) => !(idx === arr.length - 1 && line === ""))
                .map((line, j) => (
                  <span key={j} className="block">
                    {prefix}
                    {line}
                  </span>
                ))}
            </span>
          )
        })}
      </pre>
    </div>
  )
}
