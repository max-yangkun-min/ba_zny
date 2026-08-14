import { APP_VERSION } from "@/lib/app-version"

export function VersionBadge({ className = "" }: { className?: string }) {
  return (
    <span
      className={`font-mono text-[10px] leading-none text-[hsl(var(--muted-foreground))] opacity-70 ${className}`}
    >
      {APP_VERSION}
    </span>
  )
}
