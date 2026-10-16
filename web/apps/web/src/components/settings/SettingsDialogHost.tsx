import { ChunkErrorBoundary } from "@/components/common/ChunkErrorBoundary"
import { requireChunkModule, withChunkLoadTimeout } from "@/lib/stale-chunk-reload"
import { Suspense, lazy, useEffect, useState } from "react"
import { useSettingsDialog } from "./settings-dialog-store"

const LazySettingsDialog = lazy(async () => ({
  default: requireChunkModule(
    await withChunkLoadTimeout(import("./SettingsDialog"), "SettingsDialog"),
  ).SettingsDialog,
}))

export function SettingsDialogHost() {
  const { open, tab, nonce, setOpen } = useSettingsDialog()
  const [everOpened, setEverOpened] = useState(false)

  useEffect(() => {
    if (open) setEverOpened(true)
  }, [open])

  if (!open && !everOpened) return null

  return (
    <ChunkErrorBoundary label="设置">
      <Suspense
        fallback={
          <div className="fixed inset-0 z-50 grid place-items-center bg-black/45 text-sm text-white">
            <p>正在打开设置...</p>
          </div>
        }
      >
        <LazySettingsDialog
          open={open}
          tab={tab}
          focusNonce={nonce}
          onOpenChange={setOpen}
        />
      </Suspense>
    </ChunkErrorBoundary>
  )
}
