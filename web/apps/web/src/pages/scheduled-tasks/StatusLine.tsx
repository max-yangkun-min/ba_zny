import type { ReactNode } from "react"

export function StatusLine({
  icon,
  text,
  tone = "muted",
}: {
  icon?: ReactNode
  text: string
  tone?: "muted" | "error"
}) {
  return (
    <div
      className={`flex items-center gap-2 border-t border-border px-5 py-3 text-xs ${
        tone === "error" ? "text-[hsl(var(--swf-danger))]" : "text-muted-foreground"
      }`}
    >
      {icon}
      {text}
    </div>
  )
}
