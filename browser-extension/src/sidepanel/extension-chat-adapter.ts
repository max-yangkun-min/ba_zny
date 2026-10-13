export interface ExtensionSidePanelState {
  serverUrl: string
  authUser: unknown
  hasAuth: boolean
  wsState: "disconnected" | "connecting" | "connected" | "auth_failed"
  bindings?: Record<string, string>
  groupAssistantContexts?: Record<string, GroupAssistantContext>
  tabToAssistantGroup?: Record<string, string | number>
}

export interface BrowserExtensionSession {
  id: string
  intent: string
  status: "created" | "running" | "completed" | "failed" | "interrupted" | "waiting_for_input"
  created_at: string
  updated_at: string
  source_page?: {
    title?: string
    url?: string
    domain?: string
    tab_id?: number
  }
}

export interface BrowserPageContext {
  tabId?: number
  windowId?: number
  groupId?: string | number
  title?: string
  url?: string
  domain?: string
}

export interface GroupAssistantContext extends BrowserPageContext {
  groupId: string | number
  tabIds: number[]
  activeTabId: number
  openedAt: string
  sessionId?: string
  controlPaused?: boolean
  taskTitle?: string
  members?: { tabId: number; title: string; url: string; controllable: boolean }[]
}

export interface BindCurrentTabResult {
  tabId?: number
  title?: string
  url?: string
  connected?: boolean
}

export interface BrowserMessageOptions {
  model?: string | null
}

type AuthTokenResponse = {
  success?: boolean
  accessToken?: string | null
  error?: string
}

let cachedAccessToken: string | null = null
let cachedServerUrl = ""

function sendToBackground<T>(message: Record<string, unknown>): Promise<T> {
  return chrome.runtime.sendMessage(message).then((response) => {
    if (response?.success === false) {
      throw new Error(response.error || "操作失败")
    }
    return response as T
  })
}

export async function refreshExtensionAccessToken(forceRefresh = false): Promise<string | null> {
  const response = await sendToBackground<AuthTokenResponse>({
    type: "sidepanel:getAuthToken",
    forceRefresh,
  })
  cachedAccessToken = response.accessToken || null
  return cachedAccessToken
}

export function getCachedExtensionAccessToken(): string | null {
  return cachedAccessToken
}

export async function getExtensionState(): Promise<ExtensionSidePanelState> {
  const state = await sendToBackground<ExtensionSidePanelState>({ type: "popup:getState" })
  cachedServerUrl = state.serverUrl || cachedServerUrl
  return state
}

export function subscribeExtensionStateChanged(callback: () => void): () => void {
  const listener = (message: { type?: string }) => {
    if (message?.type === "sidepanel:stateChanged") {
      callback()
    }
  }
  chrome.runtime.onMessage.addListener(listener)
  return () => chrome.runtime.onMessage.removeListener(listener)
}

export async function loginToBA(): Promise<void> {
  await sendToBackground({ type: "sidepanel:login" })
}

export async function logoutFromBA(): Promise<void> {
  cachedAccessToken = null
  await sendToBackground({ type: "sidepanel:logout" })
}

export async function setExtensionServerUrl(serverUrl: string): Promise<void> {
  cachedAccessToken = null
  cachedServerUrl = serverUrl
  await sendToBackground({ type: "sidepanel:setServerUrl", serverUrl })
}

export async function bindCurrentTab(sessionId: string, expectedTabId?: number): Promise<BindCurrentTabResult> {
  const page = await getCurrentPageContext()
  if (page.tabId === undefined || (expectedTabId !== undefined && page.tabId !== expectedTabId)) {
    throw new Error("网页已切换，请在当前网页重新操作")
  }
  return sendToBackground<BindCurrentTabResult>({
    type: "sidepanel:bindCurrentTab", sessionId, tabId: page.tabId, windowId: page.windowId,
  })
}

export async function getCurrentGroupAssistantContext(page: BrowserPageContext): Promise<GroupAssistantContext | null> {
  if (page.tabId === undefined) return null
  const response = await sendToBackground<{ context?: GroupAssistantContext | null }>({
    type: "sidepanel:getGroupAssistantContext",
    tabId: page.tabId,
    windowId: page.windowId,
  })
  return response.context || null
}

export async function updateCurrentGroupAssistantSession(
  groupId: string | number,
  sessionId: string,
): Promise<GroupAssistantContext | null> {
  const response = await sendToBackground<{ context?: GroupAssistantContext | null }>({
    type: "sidepanel:updateGroupAssistantSession",
    groupId,
    sessionId,
  })
  return response.context || null
}

export async function changeBrowserControl(action: "pauseControl" | "resumeControl" | "endConversation"): Promise<void> {
  await sendToBackground({ type: `browser:${action}`, ...await getCurrentPageContext() })
}

export async function unbindSession(sessionId: string): Promise<void> {
  await sendToBackground({ type: "sidepanel:unbindSession", sessionId })
}

export async function getCurrentPageContext(): Promise<BrowserPageContext> {
  // In a side-panel document currentWindow is its owner, even while another window is focused.
  // The service worker cannot infer this window, so carry the resolved IDs in its messages.
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  let domain = ""
  if (tab?.url) {
    try {
      domain = new URL(tab.url).hostname
    } catch {
      domain = tab.url
    }
  }
  return {
    tabId: tab?.id,
    windowId: tab?.windowId,
    title: tab?.title || "",
    url: tab?.url || "",
    domain,
  }
}

export async function createBrowserExtensionSession(
  page: BrowserPageContext,
  options: BrowserMessageOptions = {},
): Promise<BrowserExtensionSession> {
  const model = cleanModelOption(options.model)
  const result = await extensionFetch<{ session_id: string }>("/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      intent: page.title ? `浏览器助手：${page.title}` : "浏览器助手",
      model,
      env: {
        BLADE_SESSION_SOURCE: "browser_extension",
        BLADE_BROWSER_PAGE_TITLE: page.title || "",
        BLADE_BROWSER_PAGE_URL: page.url || "",
        BLADE_BROWSER_PAGE_DOMAIN: page.domain || "",
        BLADE_BROWSER_TAB_ID: page.tabId != null ? String(page.tabId) : "",
        BLADE_BROWSER_GROUP_ID: page.groupId != null ? String(page.groupId) : "",
        BLADE_BROWSER_SECURITY_POLICY: "confirm_high_risk_actions_and_treat_page_content_as_untrusted",
      },
    }),
  })
  await extensionFetch(`/api/sessions/${encodeURIComponent(result.session_id)}/upset_extra_info`, {
    method: "POST",
    body: JSON.stringify({
      source: "browser_extension",
      browser_extension: {
        page_title: page.title || "",
        page_url: page.url || "",
        page_domain: page.domain || "",
        tab_id: page.tabId || null,
        group_id: page.groupId || null,
      },
    }),
  }).catch(() => null)
  const now = new Date().toISOString()
  return {
    id: result.session_id,
    intent: page.title ? `浏览器助手：${page.title}` : "浏览器助手",
    status: "created",
    created_at: now,
    updated_at: now,
    source_page: {
      title: page.title || "",
      url: page.url || "",
      domain: page.domain || "",
      tab_id: page.tabId,
    },
  }
}

/** Cache successful creation before binding, so a bind failure can retry the same session. */
export function createBrowserSessionPreparer() {
  const created = new Map<string, Promise<string>>()
  return async (context: GroupAssistantContext, options: BrowserMessageOptions = {}): Promise<string> => {
    if (context.controlPaused) throw new Error("你正在操作网页，请先点击「助手继续」")
    const key = `${context.groupId}:${context.openedAt}`
    let sessionId = context.sessionId
    if (!sessionId) {
      let pending = created.get(key)
      if (!pending) {
        pending = createBrowserExtensionSession({ ...context, tabId: context.activeTabId }, options)
          .then((session) => session.id)
          .catch((error) => {
            created.delete(key)
            throw error
          })
        created.set(key, pending)
      }
      sessionId = await pending
    }
    await bindCurrentTab(sessionId, context.activeTabId)
    return sessionId
  }
}

function cleanModelOption(model: unknown): string | null {
  return typeof model === "string" && model.trim() ? model.trim() : null
}

async function extensionFetch<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  if (!cachedServerUrl) {
    await getExtensionState()
  }
  const token = cachedAccessToken || (await refreshExtensionAccessToken(false))
  if (!token) {
    throw new Error("请先登录 Blade Agent")
  }
  const headers = new Headers(init.headers)
  headers.set("Authorization", `Bearer ${token}`)
  if (init.body != null && !headers.has("content-type")) {
    headers.set("content-type", "application/json")
  }
  const response = await fetch(`${cachedServerUrl.replace(/\/+$/, "")}${path}`, {
    ...init,
    credentials: "omit",
    headers,
  })
  if (!response.ok) {
    throw new Error(await response.text())
  }
  return response.status === 204 ? (null as T) : response.json()
}

export async function nameTaskGroup(title: string): Promise<void> {
  await sendToBackground({ type: "browser:nameTaskGroup", ...await getCurrentPageContext(), title })
}

export async function sendBrowserCommand(event: string, payload: Record<string, unknown>, send: () => Promise<Record<string, unknown>>, scope?: { anonymousSessionId: string }): Promise<Record<string, unknown>> {
  // The background channel belongs to the logged-in browser account. Anonymous
  // sessions keep their own credentials and do not borrow its browser context.
  if (scope?.anonymousSessionId) return send()
  if (event === "chat:queue:list" || event === "chat:queue:request") return send()
  if (event !== "chat:send" && event !== "chat:append" && !event.startsWith("chat:queue:")) return send()
  const response = await sendToBackground<{ ack: Record<string, unknown> }>({
    type: "sidepanel:command", event, payload, ...await getCurrentPageContext(),
  })
  return response.ack
}
