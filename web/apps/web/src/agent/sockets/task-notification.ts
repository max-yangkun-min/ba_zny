import { readStartupPreference } from "../api/startup-preferences"
import { resolveTaskNotificationTarget, type TaskNotificationTarget } from "./task-notification-target"
import { useSessionStore } from "../stores/session-store"
import { toast } from "sonner"

// 任务完成提醒。站内 toast 是兜底通道，任何环境可用；页面在后台时叠加
// 标题闪烁、favicon 角标和提示音；HTTPS 且用户授权后升级成系统级通知。
// 断网/内网 HTTP 部署下系统通知不可用（非安全上下文），站内通道不受影响。

export const TASK_NOTIFY_PREF_KEY = "ui.notify_task_done"
export const TASK_NOTIFY_SYSTEM_PREF_KEY = "ui.notify_task_done.system"

export type TaskNotifyKind = "completed" | "waiting_input"

const KIND_LABEL: Record<TaskNotifyKind, string> = {
  completed: "任务已完成",
  waiting_input: "等待你的回复",
}

type NotificationPrefs = { enabled: boolean; system: boolean }
function newPreferences(identity: unknown) {
  return {
    identity,
    enabled: true,
    system: false,
    loaded: false,
    systemLoaded: false,
    pending: null as Promise<void> | null,
    systemPending: null as Promise<void> | null,
    configured: new Set<keyof NotificationPrefs>(),
  }
}
let preferences = newPreferences(null)
const deliveredKeys = new Set<string>()

/** Called only after the host has confirmed identity; null disables delivery. */
export function setTaskNotificationIdentity(identity: unknown): void {
  if (preferences.identity === identity) return
  preferences = newPreferences(identity)
  deliveredKeys.clear()
  if (typeof document !== "undefined") restoreChrome()
}

export function isTaskNotifyEnabled(): boolean {
  return preferences.enabled
}

export function isSystemNotifyEnabled(): boolean {
  return preferences.system
}

export function configureTaskNotifications(prefs: Partial<NotificationPrefs>): void {
  for (const key of ["enabled", "system"] as const) {
    if (prefs[key] === undefined) continue
    preferences[key] = prefs[key]
    preferences.configured.add(key)
    if (key === "enabled") preferences.loaded = true
    else preferences.systemLoaded = true
  }
}

export function loadTaskNotificationPrefs(): Promise<void> {
  const state = preferences
  if (state.identity === null) return Promise.resolve()
  warmAudioOnce()
  // Each channel owns its request: an optional system preference must never
  // delay or discard the core opt-in. Defer calls to catch sync failures too.
  if (!state.loaded && !state.pending) {
    state.pending = Promise.resolve().then(() => readStartupPreference(TASK_NOTIFY_PREF_KEY)).then((value) => {
      if (preferences !== state) return
      if (!state.configured.has("enabled")) state.enabled = value !== "false"
      state.loaded = true
    }).catch(() => {
      // Retry on the next event, without bypassing an unknown saved opt-out.
    }).finally(() => { state.pending = null })
  }
  if (!state.systemLoaded && !state.systemPending) {
    state.systemPending = Promise.resolve().then(() => readStartupPreference(TASK_NOTIFY_SYSTEM_PREF_KEY)).then((value) => {
      if (preferences !== state) return
      if (!state.configured.has("system")) state.system = value === "true"
      state.systemLoaded = true
    }).catch(() => {
      // In-app delivery remains available; unknown system preferences stay off.
    }).finally(() => { state.systemPending = null })
  }
  return state.pending ?? Promise.resolve()
}

/** 系统级通知的前置条件：HTTPS/localhost 安全上下文 + 非扩展页面 + 浏览器支持。 */
export function isSystemNotifySupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof Notification !== "undefined" &&
    window.isSecureContext === true &&
    window.location.protocol !== "chrome-extension:"
  )
}

export async function requestSystemNotifyPermission(): Promise<boolean> {
  if (!isSystemNotifySupported()) return false
  if (typeof Notification.requestPermission !== "function") return false
  try {
    return (await Notification.requestPermission()) === "granted"
  } catch {
    return false
  }
}

export function notifyTaskEvent(args: {
  sessionId: string
  kind: TaskNotifyKind
  title?: string
  detail?: string
  dedupeKey?: string
}): void {
  if (typeof document === "undefined") return
  const state = preferences
  void loadTaskNotificationPrefs().then(async () => {
    if (preferences !== state || state.identity === null || !state.loaded || !state.enabled) return
    const target = await resolveTaskNotificationTarget(args.sessionId)
    if (preferences === state && target) deliverTaskEvent(args, target)
  }).catch((error: unknown) => {
    console.warn("[task-notification] 无法确认提醒归属", error)
  })
}

// activeSessionId may outlive the chat page, so Web must check the route too.
function isViewingSession(sessionId: string): boolean {
  if (document.hidden) return false
  if (window.location.protocol === "chrome-extension:") {
    return useSessionStore.getState().activeSessionId === sessionId
  }
  const match = window.location.pathname.match(
    /^\/(?:chat|p\/[^/]+\/(?:chat|elite-design)|sol\/[^/]+\/sess|elite-design|gis)\/([^/]+)\/?$/,
  )
  return match !== null && match[1] === encodeURIComponent(sessionId)
}

function deliverTaskEvent(args: {
  sessionId: string
  kind: TaskNotifyKind
  title?: string
  detail?: string
  dedupeKey?: string
}, target: TaskNotificationTarget): void {
  if (!preferences.enabled) return
  if (args.dedupeKey) {
    if (deliveredKeys.has(args.dedupeKey)) return
    if (deliveredKeys.size > 500) deliveredKeys.clear()
    deliveredKeys.add(args.dedupeKey)
  }

  // Mark the event above as handled even when the user has already seen it.
  if (args.kind === "completed" && isViewingSession(args.sessionId)) return

  const sessionLabel = target.title
  const body = [KIND_LABEL[args.kind], args.title].filter(Boolean).join(" · ")
  const description = args.detail ? `${body}\n${args.detail}` : body
  const state = preferences
  const open = (): void => {
    if (preferences !== state || state.identity === null) return
    navigateToTarget(target.path)
  }
  const options = {
    id: `task-status:${args.sessionId}`,
    description,
    duration: 8000,
    action: { label: "查看", onClick: open },
  }
  if (args.kind === "waiting_input") {
    toast.info(sessionLabel, options)
  } else {
    toast.success(sessionLabel, options)
  }

  if (document.hidden) {
    flashTitle(`${KIND_LABEL[args.kind]} · ${sessionLabel}`)
    badgeFavicon()
    chime()
    fireSystemNotification(sessionLabel, description, args.sessionId, args.kind, open)
  }
}

function navigateToTarget(target: string): void {
  if (window.location.pathname !== target) {
    window.history.pushState(window.history.state, "", target)
    window.dispatchEvent(new PopStateEvent("popstate"))
  }
}

// ---- 标题闪烁 + favicon 角标 ----

let savedTitle: string | null = null
let flashTimer: number | null = null
let visibilityBound = false

function bindVisibilityRestore(): void {
  if (visibilityBound) return
  visibilityBound = true
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) restoreChrome()
  })
}

function flashTitle(text: string): void {
  bindVisibilityRestore()
  savedTitle ??= document.title
  if (flashTimer !== null) window.clearInterval(flashTimer)
  let showAlt = false
  flashTimer = window.setInterval(() => {
    document.title = showAlt ? savedTitle ?? text : `【${text}】`
    showAlt = !showAlt
  }, 900)
}

let savedFaviconHref: string | null = null
let badgedFaviconHref: string | null = null
let badgeBuilding = false

function faviconLink(): HTMLLinkElement | null {
  return document.querySelector<HTMLLinkElement>('link[rel~="icon"]')
}

function badgeFavicon(): void {
  const link = faviconLink()
  if (!link) return
  savedFaviconHref ??= link.href
  if (badgedFaviconHref) {
    link.href = badgedFaviconHref
    return
  }
  if (badgeBuilding) return
  badgeBuilding = true
  const image = new Image()
  image.onload = () => {
    const size = 32
    const canvas = document.createElement("canvas")
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext("2d")
    if (!ctx) return
    ctx.drawImage(image, 0, 0, size, size)
    ctx.beginPath()
    ctx.arc(size - 8, 8, 7, 0, Math.PI * 2)
    ctx.fillStyle = "#e5484d"
    ctx.fill()
    ctx.lineWidth = 2
    ctx.strokeStyle = "#ffffff"
    ctx.stroke()
    badgedFaviconHref = canvas.toDataURL("image/png")
    const current = faviconLink()
    if (current && document.hidden) current.href = badgedFaviconHref
  }
  image.onerror = () => {
    badgeBuilding = false
  }
  image.src = link.href
}

function restoreChrome(): void {
  if (flashTimer !== null) {
    window.clearInterval(flashTimer)
    flashTimer = null
  }
  if (savedTitle !== null) {
    document.title = savedTitle
    savedTitle = null
  }
  const link = faviconLink()
  if (link && savedFaviconHref !== null) {
    link.href = savedFaviconHref
    savedFaviconHref = null
  }
}

// ---- 提示音 ----

let audioCtx: AudioContext | null = null
let audioWarmed = false

// AudioContext 需要一次用户手势才能真正出声；在首个 pointerdown 上预热。
function warmAudioOnce(): void {
  if (typeof document === "undefined" || audioWarmed) return
  audioWarmed = true
  document.addEventListener(
    "pointerdown",
    () => {
      try {
        audioCtx ??= new AudioContext()
        void audioCtx.resume().catch(() => {})
      } catch {
        // 无音频设备或被策略禁用：静默跳过提示音。
      }
    },
    { once: true },
  )
}

function chime(): void {
  try {
    audioCtx ??= new AudioContext()
    if (audioCtx.state !== "running") {
      void audioCtx.resume().catch(() => {})
      return
    }
    const start = audioCtx.currentTime
    for (const [index, freq] of [880, 660].entries()) {
      const osc = audioCtx.createOscillator()
      const gain = audioCtx.createGain()
      osc.type = "sine"
      osc.frequency.value = freq
      const t0 = start + index * 0.16
      gain.gain.setValueAtTime(0, t0)
      gain.gain.linearRampToValueAtTime(0.12, t0 + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.15)
      osc.connect(gain)
      gain.connect(audioCtx.destination)
      osc.start(t0)
      osc.stop(t0 + 0.16)
    }
  } catch {
    // 音频不可用时提醒的其余通道不受影响。
  }
}

// ---- 系统级通知 ----

function fireSystemNotification(
  sessionLabel: string,
  body: string,
  sessionId: string,
  kind: TaskNotifyKind,
  open: () => void,
): void {
  if (!preferences.system || !isSystemNotifySupported()) return
  if (Notification.permission !== "granted") return
  try {
    const icon = faviconLink()?.href
    const notification = new Notification(sessionLabel, {
      body,
      tag: `blade-task-${sessionId}-${kind}`,
      ...(icon ? { icon } : {}),
    })
    notification.onclick = () => {
      window.focus()
      open()
      notification.close()
    }
  } catch {
    // 某些运行环境（扩展页、被策略禁用）构造会抛错，静默降级为站内提醒。
  }
}
