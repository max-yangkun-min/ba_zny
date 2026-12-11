import type { ProfileChangedPayload } from "../types/socket-events"
import type { UnitLocks } from "./unit"
import type { BladeClient } from "../blade-client"
import { PackRecordsResource } from "./pack-records"

export type PackAction =
  | { type: "new_chat"; prompt?: string; send?: boolean }
  | { type: "open"; target: string }

export interface ProfileComponent {
  id: string
  title: string
  regions: string[]
  kind?: "iframe" | "link" | "action"
  url?: string
  open_mode?: "panel" | "window"
  action?: PackAction
  entry?: string
  pack?: string
  icon?: string
  title_override?: boolean
  reserved?: boolean
}
export interface PackLayoutOperation {
  op: "hide" | "show" | "add" | "move" | "set"
  title?: string
  icon?: string
  target?: string
  region?: string
  component?: string
  after?: string
  first?: boolean
  open_mode?: "panel" | "window"
}
export interface PersonalLayoutOperation {
  op: "hide" | "show"
  target: string
}
export interface ProfileAdjustment {
  region: string
  id: string
  title: string
  visible: boolean
}
export interface StyleAppearance {
  theme: "default" | "military" | "win98" | "zny"
  detail: "normal" | "lite"
}
export interface StyleSummary {
  name: string
  title: string
  summary: string
  preview: string
  current: boolean
  source: "builtin" | "style"
  default: boolean
  has_triggers: boolean
}
export interface HomeSettings {
  content: "scenarios" | "skills" | "cases"
  featured_skills?: string[]
  cases?: string[]
}

export interface PackManifest {
  skills_market_and_mine?: boolean
  home?: HomeSettings
  http?: { url: string; methods: string[]; headers?: Record<string, string> }[]
  icon?: string
  kind?: "style" | "unit" | "miniapp"
  default_style?: string
  styles?: { unavailable?: string[] }
  miniapps?: { name: string; open: boolean }[]
  locks?: UnitLocks
  strings?: Record<string, string>
  summary?: string
  preview?: string
  appearance?: StyleAppearance
  name: string
  version: string
  title: string
  layout?: PackLayoutOperation[]
  components?: ProfileComponent[]
  persona?: string
  hooks?: Record<string, unknown[]>
  permissions?: string[]
  collections?: { name: string; title?: string; fields: Record<string, string> }[]
  triggers?: { id: string; on: string; function: string; deliver: Record<string, unknown> }[]
  limits?: { daily_wakeups: number; consecutive_event_turns: number }
}
export interface InstalledPack {
  manifest: PackManifest
  files: Record<string, string>
  source: "builtin" | "style" | "miniapp"
  enabled: boolean
  digest: string
}
type PackResponseFields = { [name: string]: PackResponseFields | null }

export interface PackPermission {
  name: string
  label: string
  note?: string
  routes: { method: string; pattern: string; query?: string[]; response?: PackResponseFields }[]
}
/** The server computes composition. Hosts only select available renderers. */
export interface MiniappSummary {
  name: string
  title: string
  icon?: string
  nav?: string
  right?: string
  permissions?: PackPermission[]
  hidden_by_me: boolean
}

export interface PackProfile {
  skills_market_and_mine?: boolean
  home?: HomeSettings
  permission_catalog?: PackPermission[]
  miniapps?: MiniappSummary[]
  adjustments: ProfileAdjustment[]
  style: { name: string; title: string }
  style_locked?: boolean
  appearance: StyleAppearance
  version: string
  regions: Record<string, ProfileComponent[]>
  hidden: string[]
  packs: { name: string; version: string; title: string }[]
  agent: {
    hooks: { pack: string; hooks: Record<string, unknown[]> }[]
    persona: { pack: string; text: string }[]
    collections: { pack: string; name: string; title?: string; fields: Record<string, string> }[]
  }
  warnings: string[]
  strings?: Record<string, string>
}

export class ProfileResource {
  constructor(private readonly client: BladeClient) {}

  get(init?: RequestInit): Promise<PackProfile> {
    return this.client.jsonFromInit("/api/profile", init)
  }

  /** Also refresh after reconnect, since changes may have happened offline. */
  onChanged(listener: (payload?: ProfileChangedPayload) => void): () => void {
    let socket = this.client.socket()
    const connected = () => listener()
    const bind = () => { socket.on("profile:changed", listener); socket.on("connect", connected) }
    const unbind = () => { socket.off("profile:changed", listener); socket.off("connect", connected) }
    bind()
    const off = this.client.onSocketReplaced(() => {
      unbind()
      socket = this.client.socket()
      bind()
      listener()
    })
    return () => { off(); unbind() }
  }
}

export interface PackEvent {
  id: string
  pack: string
  version: string
  dedupe_key: string
  type: string
  payload: unknown
  status: "pending" | "delivered" | "skipped" | "failed"
  reason: string
  created_at: string
}

export interface PackSessionStatus {
  tag?: string
  state: "idle" | "running" | "waiting_input"
  title: string
  last_reply?: { text: string; at: string }
}

export class PacksResource {
  readonly records: PackRecordsResource
  constructor(private readonly client: BladeClient) { this.records = new PackRecordsResource(client) }
  sessionByTag(name: string, tag: string, init?: RequestInit): Promise<{ session_id: string }> {
    return this.client.jsonFromInit(`/api/packs/${encodeURIComponent(name)}/sessions/by-tag?${new URLSearchParams({ tag })}`, init)
  }
  createSession(name: string, input: { tag?: string; title?: string; request_id?: string }, init?: RequestInit): Promise<{ session_id: string }> {
    return this.client.jsonFromInit(`/api/packs/${encodeURIComponent(name)}/sessions`, { ...init, method: "POST", body: JSON.stringify(input) })
  }
  sessionStatus(name: string, sessionId: string, init?: RequestInit): Promise<PackSessionStatus> {
    return this.client.jsonFromInit(`/api/packs/${encodeURIComponent(name)}/sessions/${encodeURIComponent(sessionId)}/status`, init)
  }
  sessionMembership(name: string, sessionId: string, init?: RequestInit): Promise<{ session_id: string }> {
    return this.client.jsonFromInit(`/api/packs/${encodeURIComponent(name)}/sessions/${encodeURIComponent(sessionId)}/membership`, init)
  }
  emitEvent(name: string, input: { type: string; payload: unknown; dedupe_key: string }, init?: RequestInit): Promise<PackEvent> {
    return this.client.jsonFromInit(`/api/packs/${encodeURIComponent(name)}/events`, { ...init, method: "POST", body: JSON.stringify(input) })
  }
  event(name: string, id: string, init?: RequestInit): Promise<PackEvent> {
    return this.client.jsonFromInit(`/api/packs/${encodeURIComponent(name)}/events/${encodeURIComponent(id)}`, init)
  }
  hookKey(name: string, rotate = false, init?: RequestInit): Promise<{ configured: boolean; url: string; key?: string }> {
    return this.client.jsonFromInit(`/api/packs/${encodeURIComponent(name)}/hook-key`, { ...init, method: rotate ? "POST" : "GET" })
  }
  clearSimulated(name: string, collection: string, init?: RequestInit): Promise<{ deleted: number }> {
    return this.client.jsonFromInit(`/api/packs/${encodeURIComponent(name)}/simulated-records/${encodeURIComponent(collection)}`, { ...init, method: "DELETE" })
  }
  setMiniappHidden(name: string, hidden: boolean): Promise<PackProfile> {
    return this.client.json("PUT", `/api/me/miniapps/${encodeURIComponent(name)}/hidden`, { hidden })
  }
  list(): Promise<{ items: InstalledPack[] }> { return this.client.json("GET", "/api/packs") }
  /** Restore defaults of the current style, keeping other styles and extensions. */
  reset(): Promise<PackProfile> { return this.client.json("POST", "/api/packs/reset") }
  applyLayout(ops: PersonalLayoutOperation[]): Promise<PackProfile> {
    return this.client.json("POST", "/api/packs/layout", { ops })
  }
  file(name: string, path: string, init?: RequestInit): Promise<string> {
    return this.client.textFromInit(`/api/packs/${encodeURIComponent(name)}/files/${path.split("/").map(encodeURIComponent).join("/")}`, init)
  }
}

export class StylesResource {
  constructor(private readonly client: BladeClient) {}
  list(): Promise<{ items: StyleSummary[]; locked?: boolean }> { return this.client.json("GET", "/api/styles") }
  select(name: string): Promise<PackProfile> {
    return this.client.json("POST", `/api/styles/${encodeURIComponent(name)}/select`)
  }
  reset(): Promise<PackProfile> { return this.client.json("POST", "/api/styles/reset") }
  file(name: string, path: string, init?: RequestInit): Promise<string> {
    return this.client.textFromInit(`/api/styles/${encodeURIComponent(name)}/files/${path.split("/").map(encodeURIComponent).join("/")}`, init)
  }
}
