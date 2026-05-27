const VERSION_LABEL = import.meta.env.DEV
  ? "DEV"
  : (import.meta.env.VITE_APP_VERSION ?? "unknown")

export function VersionBadge({ className = "" }: { className?: string }) {
  return (
    <span
      className={`font-mono text-[10px] leading-none text-[hsl(var(--muted-foreground))] opacity-70 ${className}`}
    >
      {VERSION_LABEL}
    </span>
  )
}
