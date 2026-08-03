import { useUiStore } from "@/agent"
import { useEffect, useRef } from "react"

/**
 * Factory shells keep their own responsive visibility state outside useUiStore.
 * Reveal that outer shell whenever a preview or workspace tab is activated.
 */
export function useRightPanelReveal(onReveal: () => void, enabled = true) {
  const activationId = useUiStore((state) => state.rightTabActivationId)
  const previousActivationIdRef = useRef(activationId)

  useEffect(() => {
    const previousActivationId = previousActivationIdRef.current
    previousActivationIdRef.current = activationId
    if (enabled && previousActivationId !== activationId) {
      onReveal()
    }
  }, [activationId, enabled, onReveal])
}
