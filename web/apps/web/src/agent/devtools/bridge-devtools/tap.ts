import type { BridgeEventInput, RegisteredIframeEntry } from "./types"

function isDev() {
  return (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV === true
}

const PENDING_EVENT_LIMIT = 500
const pendingEvents: BridgeEventInput[] = []

export function tapBridgeEvent(event: BridgeEventInput) {
  if (!isDev()) return
  const hook = globalThis.__bladeBridgeDevtools
  if (hook) {
    hook.record(event)
    return
  }
  // hook 异步安装，启动阶段事件（如首个 postTheme、早期 host 消息）
  // 在 mount 前触达，直接丢弃会让 debugger 错过初始化链，故先入队。
  if (pendingEvents.length >= PENDING_EVENT_LIMIT) {
    pendingEvents.shift()
  }
  pendingEvents.push(event)
}

export function flushPendingBridgeEvents() {
  const hook = globalThis.__bladeBridgeDevtools
  if (!hook) return
  for (const event of pendingEvents) {
    hook.record(event)
  }
  pendingEvents.length = 0
}

interface PendingRegistration {
  entry: RegisteredIframeEntry
  unregister: (() => void) | null
}

const pendingRegistrations: PendingRegistration[] = []

export function registerBridgeIframe(entry: RegisteredIframeEntry) {
  if (!isDev()) return () => {}
  const hook = globalThis.__bladeBridgeDevtools
  if (hook) {
    return hook.registerIframe(entry)
  }
  // devtools hook 在 main.tsx 里通过动态 import 异步安装，ResourceIframe
  // 可能先于 hook mount。先把 entry 排进队列，mount 时 flush 掉。
  const pending: PendingRegistration = { entry, unregister: null }
  pendingRegistrations.push(pending)
  return () => {
    const idx = pendingRegistrations.indexOf(pending)
    if (idx >= 0) pendingRegistrations.splice(idx, 1)
    pending.unregister?.()
  }
}

export function flushPendingIframeRegistrations() {
  const hook = globalThis.__bladeBridgeDevtools
  if (!hook) return
  for (const pending of pendingRegistrations) {
    pending.unregister = hook.registerIframe(pending.entry)
  }
  pendingRegistrations.length = 0
}
