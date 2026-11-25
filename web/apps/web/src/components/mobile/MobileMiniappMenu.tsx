import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { isPackRightTab } from "@/agent/lib/right-tab-registry"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import { Sheet, SheetContent, SheetTitle } from "@blade-hq/ui/composites/sheet"
import { Blocks } from "lucide-react"
import { lazy, Suspense, useRef } from "react"
import { useLocation, useSearch } from "wouter"
import { useLiveLocation } from "../layout/RouteTransition"
import { MOBILE_SHEET_OVERLAY_CLASS } from "./mobile-sheet"

const PackFrame = lazy(() => import("@/components/pack/PackFrame").then((module) => ({ default: module.PackFrame })))

export function MobileMiniappMenu({ sessionId, rightTarget }: { sessionId: string; rightTarget: string | null }) {
  const right = usePackProfileStore((state) => state.profile?.regions.right)
  const tabs = right?.filter(isPackRightTab) ?? []
  const selected = tabs.find((tab) => tab.id === rightTarget)
  const [location, navigate] = useLocation()
  const search = useSearch()
  const liveLocation = useLiveLocation()
  const trigger = useRef<HTMLButtonElement>(null)

  if (tabs.length === 0) return null

  const openMiniapp = (id: string) => {
    const params = new URLSearchParams(search)
    params.set("right_panel", id)
    navigate(`${location}?${params}`)
  }

  const closeMiniapp = () => {
    if (liveLocation.path !== location) return
    const params = new URLSearchParams(liveLocation.search)
    if (!params.has("right_panel")) return
    params.delete("right_panel")
    navigate(params.size ? `${liveLocation.path}?${params}` : liveLocation.path, { replace: true })
  }

  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <button
            ref={trigger}
            type="button"
            aria-label="对话小程序"
            className="grid h-11 w-11 place-items-center rounded-lg text-muted-foreground"
          >
            <Blocks size={20} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {tabs.map((tab) => (
            <DropdownMenuItem key={tab.id} className="min-h-11" onSelect={() => openMiniapp(tab.id)}>
              {tab.title}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <Sheet open={Boolean(selected)} onOpenChange={(open) => { if (!open) closeMiniapp() }}>
        <SheetContent
          side="bottom"
          aria-describedby={undefined}
          overlayClassName={MOBILE_SHEET_OVERLAY_CLASS}
          className="gap-0 data-[side=bottom]:h-[85dvh]"
          style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            trigger.current?.focus()
          }}
        >
          <SheetTitle className="min-h-14 truncate border-b border-border py-4 pl-4 pr-14">
            {selected?.title}
          </SheetTitle>
          {selected ? (
            <div className="min-h-0 flex-1">
              <Suspense fallback={<p className="p-6 text-muted-foreground">正在加载页面...</p>}>
                <PackFrame key={selected.id} component={selected} sessionId={sessionId} />
              </Suspense>
            </div>
          ) : null}
        </SheetContent>
      </Sheet>
    </>
  )
}
