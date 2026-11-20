import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { APP_VERSION } from "@/lib/app-version"

export function VersionBadge({ className = "", inSettings = false }: { className?: string; inSettings?: boolean }) {
  const visible = usePackProfileStore((state) => state.profile?.regions["sidebar.badges"]?.some((c) => c.id === "sidebar.version") ?? false)
  if (!inSettings && !visible) return null
  return (
    <span
      className={`font-mono text-[10px] leading-none text-muted-foreground opacity-70 ${className}`}
    >
      {APP_VERSION}
    </span>
  )
}
