import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { NAV_TAB_ICONS } from "@/lib/nav-tabs"
import { APP_VERSION } from "@/lib/app-version"

export function VersionBadge({ className = "", inSettings = false }: { className?: string; inSettings?: boolean }) {
  const badge = usePackProfileStore((state) => state.profile?.regions["sidebar.badges"]?.find((c) => c.id === "sidebar.version"))
  if (!inSettings && !badge) return null
  const Icon = inSettings ? undefined : NAV_TAB_ICONS[badge?.icon ?? ""]
  return (
    <span
      className={`font-mono text-[10px] leading-none text-muted-foreground opacity-70 ${Icon ? "inline-flex items-center gap-1" : ""} ${className}`}
    >
      {Icon ? <Icon size={12} aria-hidden="true" /> : null}
      {APP_VERSION}
    </span>
  )
}
