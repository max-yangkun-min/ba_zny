import { useCallback, useEffect, useSyncExternalStore } from "react"
import type { BladePopupOptions } from "../../client"
import { useBladeClient } from "../provider"

export function useBladeConnection() {
  const client = useBladeClient()
  const snapshot = useSyncExternalStore(
    useCallback((listener) => client.auth.subscribe(listener), [client]),
    useCallback(() => client.auth.getConnectionSnapshot(), [client]),
    useCallback(() => client.auth.getConnectionSnapshot(), [client]),
  )

  useEffect(() => {
    void client.auth.restore()
  }, [client])

  return {
    ...snapshot,
    connect: useCallback(
      (options?: BladePopupOptions) => client.auth.connectWithPopup(options),
      [client],
    ),
    disconnect: useCallback(() => client.auth.disconnect(), [client]),
    retry: useCallback(() => client.auth.retry(), [client]),
    setBaseUrl: useCallback((baseUrl: string) => client.setBaseUrl(baseUrl), [client]),
  }
}

export type UseBladeConnectionResult = ReturnType<typeof useBladeConnection>
