const clocks = new WeakMap<object, { serverTime: number; receivedAt: number }>()

export function syncServerTime(client: object, timestamp: unknown, receivedAt = performance.now()) {
  if (typeof timestamp !== "string") return
  const serverTime = Date.parse(timestamp)
  if (!Number.isFinite(serverTime)) return
  const current = getServerTime(client, receivedAt)
  clocks.set(client, { serverTime: Math.max(serverTime, current ?? serverTime), receivedAt })
}

export function getServerTime(client: object | null, now = performance.now()): number | null {
  const clock = client ? clocks.get(client) : undefined
  return clock ? clock.serverTime + Math.max(0, now - clock.receivedAt) : null
}
