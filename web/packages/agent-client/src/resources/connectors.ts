import type { BladeClient } from "../blade-client"
import type { SessionPluginConfigState, SessionPluginConfigUpdate } from "./sessions"

export interface ConnectorConnection {
  status: "disconnected" | "connected" | "auth_required"
  revision: number
  account_label: string
  verified_at: string
}

export interface AccountConnector {
	 authorization?: { type: "browser"; url: string } | null
  name: string
  display_name: string
  operations: number
  connection: ConnectorConnection
  description: string
  source: "personal" | "builtin"
  active: boolean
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

  verify(name: string): Promise<ConnectorConnectionView> {
    return this.client.json("POST", `/api/connectors/${encodeURIComponent(name)}/connection:verify`)
  }

  disconnect(name: string): Promise<ConnectorConnectionView> {
    return this.client.json("DELETE", `/api/connectors/${encodeURIComponent(name)}/connection`)
  }
}
