import { useAuthStore } from "@/agent"
import { ChunkErrorBoundary } from "@/components/common/ChunkErrorBoundary"
import { requireChunkModule, withChunkLoadTimeout } from "@/lib/stale-chunk-reload"
import { lazy, Suspense, useEffect } from "react"
import { closeRechargeDialog, useRechargeDialogStore } from "./recharge-dialog-store"

const LazyRechargeDialog = lazy(async () => ({
  default: requireChunkModule(
    await withChunkLoadTimeout(import("./RechargeDialog"), "RechargeDialog"),
  ).RechargeDialog,
}))

export function RechargeDialogHost() {
  const requestedBy = useRechargeDialogStore((state) => state.userId)
  const userId = useAuthStore((state) => state.user?.id)

  useEffect(() => closeRechargeDialog, [])

  if (!userId || userId !== requestedBy) return null
  return (
    <ChunkErrorBoundary label="余额充值">
      <Suspense fallback={null}>
        <LazyRechargeDialog userId={userId} onClose={closeRechargeDialog} />
      </Suspense>
    </ChunkErrorBoundary>
  )
}
