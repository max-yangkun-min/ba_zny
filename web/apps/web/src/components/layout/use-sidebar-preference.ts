import { useUiStore } from "@/agent"

export function useSidebarPreference() {
  const sidebarMode = useUiStore((state) => state.desktopSidebarMode)
  const desktopSidebarExpandedSize = useUiStore((state) => state.desktopSidebarExpandedSize)
  const handleSidebarModeChange = useUiStore((state) => state.setDesktopSidebarMode)
  const handleSidebarExpandedSizeChange = useUiStore((state) => state.setDesktopSidebarExpandedSize)

  return {
    sidebarMode,
    desktopSidebarExpandedSize,
    handleSidebarModeChange,
    handleSidebarExpandedSizeChange,
  }
}
