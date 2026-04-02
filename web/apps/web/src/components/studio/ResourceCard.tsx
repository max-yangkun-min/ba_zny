import type { ReactNode } from "react"

type ResourceCardProps = {
  name: string
  description: string
  tags: string[]
  status?: ReactNode
  metadata?: ReactNode
  selected: boolean
  onClick: () => void
}

export function ResourceCard({
  name,
  description,
  tags,
  status,
  metadata,
  selected,
  onClick,
}: ResourceCardProps) {
  const cardClass = [
    "w-full rounded-lg border px-3.5 py-3 text-left transition-colors",
    selected
      ? "border-[hsl(var(--studio-primary))] border-l-4 bg-[hsl(var(--studio-accent))]"
      : "border-white/12 bg-[hsl(var(--card))] hover:border-[hsl(var(--studio-primary))] hover:bg-[hsl(var(--studio-accent))]",
  ].join(" ")

  return (
    <button type="button" onClick={onClick} className={cardClass}>
      <div className="mb-1 flex items-start justify-between gap-2">
        <h3 className="text-sm font-semibold text-white">{name}</h3>
        {status ? <div className="text-xs text-white/65">{status}</div> : null}
      </div>
      <p className="truncate text-xs text-white/65">{description}</p>
      {metadata ? <div className="mt-1 text-xs text-white/65">{metadata}</div> : null}
      <div className="mt-2 flex flex-wrap gap-1.5">
        {tags.map((tag) => (
          <span
            key={tag}
            className="rounded-full border border-[hsl(var(--studio-primary))] px-2 py-0.5 text-[11px] text-[hsl(var(--studio-primary))]"
          >
            {tag}
          </span>
        ))}
      </div>
    </button>
  )
}
