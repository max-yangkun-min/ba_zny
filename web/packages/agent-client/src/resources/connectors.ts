export function isLocalConnectorName(name: string): boolean {
 return name.startsWith("connector.personal.") || name.startsWith("connector.builtin.")
}

import type { BladeClient } from "../blade-client"
import type { SessionPluginConfigState, SessionPluginConfigUpdate } from "./sessions"

export interface ConnectorConnection {
  status: "disconnected" | "connected" | "auth_required"
  revision: number
  account_label: string
  verified_at: string
}

export interface AccountConnector {
  available?: boolean
	 authorization?: { type: "browser"; url: string } | null
  name: string
  display_name: string
  operations: number
  connection: ConnectorConnection
  description: string
  source: "personal" | "builtin"
  active: boolean
}

export interface ConnectorDraft {
  display_name: string
  description: string
  url?: string
  bearer_token?: string
}

export interface ConnectorConnectionView {
  url?: string | null
  description?: string

  display_name?: string
	 authorization?: { type: "browser"; url: string } | null
  name: string
  config: SessionPluginConfigState
  connection: ConnectorConnection
}

export class ConnectorsResource {
  constructor(private client: BladeClient) {}

  create(draft: ConnectorDraft & { url: string }): Promise<{ name: string }> {
    return this.client.json("POST", "/api/connectors", draft)
  }

  update(name: string, draft: ConnectorDraft): Promise<{ name: string }> {
    return this.client.json("PATCH", `/api/connectors/${encodeURIComponent(name)}`, draft)
  }

  delete(name: string): Promise<{ name: string }> {
    return this.client.json("DELETE", `/api/connectors/${encodeURIComponent(name)}`)
  }

  /** Create a generation conversation and send its visible Skill request.
   * Hosts use onCreated only to register caches and navigate before sending. */
  async startGeneration({ connector, onCreated, initiator = "sdk" }: {
    connector?: Pick<AccountConnector, "name" | "display_name">
    onCreated?: (created: { session_id: string; intent: string }) => void | Promise<void>
    initiator?: "ui" | "sdk"
  } = {}): Promise<{ session_id: string; sent: boolean }> {
    const intent = connector ? "修改连接器" : "创建连接器"
    const request = connector ? "修改选定的连接器" : "创建连接器"
    const { session_id } = await this.client.sessions.createSessionWithRequest({ intent, solution_id: "connector_generate", initiator })
    await onCreated?.({ session_id, intent })
    const session = await this.client.sessions.connect(session_id)
    try {
      const sent = await session.send(`请使用连接器生成器，帮我${request}。先确认我希望连接的系统和需要的功能，再按技能引导我完成。`, {
        mode: "executing", refs: [{ provider: "skill", id: "generate-connector", label: "连接器生成器" }],
        ...(connector ? { contextAttachments: [{
          id: "connector-generation-target", label: "选定的连接器",
          content: JSON.stringify({ name: connector.name, display_name: connector.display_name }),
          update_format: "snapshot" as const,
        }] } : {}),
      })
      return { session_id, sent }
    } finally { session.dispose() }
  }

  list(init?: RequestInit): Promise<{ connectors: AccountConnector[] }> {
    return this.client.jsonFromInit("/api/connectors", init)
  }

  listForSession(sessionId: string, init?: RequestInit): Promise<{ connectors: AccountConnector[] }> {
    return this.client.jsonFromInit(`/api/connectors?session_id=${encodeURIComponent(sessionId)}`, init)
  }

  read(name: string, init?: RequestInit): Promise<ConnectorConnectionView> {
    return this.client.jsonFromInit(`/api/connectors/${encodeURIComponent(name)}/connection`, init)
  }

  connect(name: string, update: SessionPluginConfigUpdate & { session_id?: string }, init?: RequestInit): Promise<ConnectorConnectionView> {
    return this.client.jsonFromInit(`/api/connectors/${encodeURIComponent(name)}/connection`, {
      method: "PUT", body: JSON.stringify(update), ...init,
    })
  }

  browserAuthorizationUrl(name: string): string {
    return new URL(`connector-auth/${encodeURIComponent(name)}`, `${this.client.options.baseUrl.replace(/\/$/, "")}/`).toString()
  }

  /** One-use, one-minute identity handoff to this client's trusted Blade origin.
   * Tokens travel only through a source/origin-bound message, never a URL/storage. */
  bindBrowserAuthorizationFrame(frame: HTMLIFrameElement, name: string): () => void {
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(32)), (value) => value.toString(16).padStart(2, "0")).join("")
    const url = new URL(this.browserAuthorizationUrl(name), window.location.href)
    url.searchParams.set("embedded", "1")
    url.searchParams.set("handoff", nonce)
    url.searchParams.set("parent_origin", window.location.origin)
    const receive = (event: MessageEvent) => {
      if (event.origin !== url.origin || event.source !== frame.contentWindow || event.data?.type !== "blade:connector-auth-ready" || event.data?.nonce !== nonce) return
      cleanup()
      frame.contentWindow?.postMessage({ type: "blade:connector-auth-identity", nonce, token: this.client.token }, url.origin)
    }
    const timeout = window.setTimeout(() => cleanup(), 60_000)
    const cleanup = () => { window.clearTimeout(timeout); window.removeEventListener("message", receive) }
    window.addEventListener("message", receive)
    frame.src = url.toString()
    return cleanup
  }

  async startBrowserAuthorization(name: string, sessionId?: string): Promise<{ session_id: string; view: ConnectorConnectionView }> {
    const view = await this.read(name)
    if (view.authorization?.type !== "browser") throw new Error("该连接器没有网页登录入口")
    const id = sessionId ?? (await this.client.sessions.createSessionWithRequest({
      intent: `连接 ${view.display_name || "业务系统"}`, memory_enabled: false,
    })).session_id
    // Existing browser endpoints enforce ownership for both fresh and reused sessions.
    await this.client.json("POST", `/api/sessions/${encodeURIComponent(id)}/browser/wake`, {})
    const tabs = await this.client.json<{ data?: Array<{ url: string }> }>("GET", `/api/sessions/${encodeURIComponent(id)}/browser/tabs`)
    const hasBusinessTab = tabs.data?.some(({ url }) => url && url !== "about:blank" && !/^http:\/\/(?:127\.0\.0\.1|localhost):9223\/home(?:[/?#]|$)/.test(url))
    if (!sessionId || !hasBusinessTab) await this.client.json("POST", `/api/sessions/${encodeURIComponent(id)}/browser/tabs`, { url: view.authorization.url })
    return { session_id: id, view }
  }

  verify(name: string): Promise<ConnectorConnectionView> {
    return this.client.json("POST", `/api/connectors/${encodeURIComponent(name)}/connection:verify`)
  }

  disconnect(name: string): Promise<ConnectorConnectionView> {
    return this.client.json("DELETE", `/api/connectors/${encodeURIComponent(name)}/connection`)
  }
}
