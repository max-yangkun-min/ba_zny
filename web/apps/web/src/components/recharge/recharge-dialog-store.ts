import { create } from "zustand"
import { useAuthStore, useRuntimeFeaturesStore } from "@/agent"

export const useRechargeDialogStore = create<{ userId: string | null }>(() => ({ userId: null }))

export function openRechargeDialog() {
  const userId = useAuthStore.getState().user?.id
  if (userId && useRuntimeFeaturesStore.getState().rechargeAvailable) {
    useRechargeDialogStore.setState({ userId })
  }
}

export function closeRechargeDialog() {
  useRechargeDialogStore.setState({ userId: null })
}

export function useRechargeAvailable() {
  const available = useRuntimeFeaturesStore((state) => state.rechargeAvailable)
  const user = useAuthStore((state) => state.user)
  return available && Boolean(user)
}
