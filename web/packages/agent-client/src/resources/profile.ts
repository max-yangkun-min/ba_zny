import type { BladeClient } from "../blade-client"
import { PackRecordsResource } from "./pack-records"

export interface ProfileComponent {
  id: string
  title: string
  regions: string[]
  kind?: "iframe"
  entry?: string
  pack?: string
  reserved?: boolean
}
export interface PackLayoutOperation {
  op: "hide" | "show" | "add" | "move"
  target?: string
  region?: string
  component?: string
  after?: string
  first?: boolean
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
  theme: "default" | "military" | "win98"
  detail: "normal" | "lite"
}
export interface StyleSummary {
  name: string
  title: string
  summary: string
  preview: string
  current: boolean
  has_triggers: boolean
  unavailable_reason?: string
}
export interface PackManifest {
  kind?: "style"
  summary?: string
  preview?: string
  appearance?: StyleAppearance
  landing?: string
  name: string
  version: string
  title: string
  layout?: PackLayoutOperation[]
  components?: ProfileComponent[]
  persona?: string
  hooks?: Record<string, unknown[]>
  collections?: { name: string; title?: string; fields: Record<string, string> }[]
  triggers?: { id: string; on: string; function: string; deliver: Record<string, unknown> }[]
  limits?: { daily_wakeups: number; consecutive_event_turns: number }
}
export interface InstalledPack {
  manifest: PackManifest
  files: Record<string, string>
  source: "builtin" | "fixture" | "user"
  enabled: boolean
  digest: string
}
/** The server computes composition. Hosts only select available renderers. */
export interface PackProfile {
  adjustments: ProfileAdjustment[]
  style: { name: string; title: string }
  appearance: StyleAppearance
  landing: { component: string; href: string }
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
}

export class ProfileResource {
  constructor(private readonly client: BladeClient) {}

  get(init?: RequestInit): Promise<PackProfile> {
    return this.client.jsonFromInit("/api/profile", init)
  }

  /** Also refresh after reconnect, since changes may have happened offline. */
  onChanged(listener: () => void): () => void {
    let socket = this.client.socket()
    const bind = () => { socket.on("profile:changed", listener); socket.on("connect", listener) }
    const unbind = () => { socket.off("profile:changed", listener); socket.off("connect", listener) }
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

export class PacksResource {
  readonly records: PackRecordsResource
  constructor(private readonly client: BladeClient) { this.records = new PackRecordsResource(client) }
  sessionByTag(name: string, tag: string, init?: RequestInit): Promise<{ session_id: string }> {
    return this.client.jsonFromInit(`/api/packs/${encodeURIComponent(name)}/sessions/by-tag?${new URLSearchParams({ tag })}`, init)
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
  list(): Promise<{ items: InstalledPack[] }> { return this.client.json("GET", "/api/packs") }
  save(manifest: PackManifest, files: Record<string, string> = {}): Promise<PackProfile> {
    return this.client.json("POST", "/api/packs", { manifest, files })
  }
  enable(name: string): Promise<PackProfile> {
    return this.client.json("POST", `/api/packs/${encodeURIComponent(name)}/enable`)
  }
  disable(name: string): Promise<PackProfile> {
    return this.client.json("POST", `/api/packs/${encodeURIComponent(name)}/disable`)
  }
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
  list(): Promise<{ items: StyleSummary[] }> { return this.client.json("GET", "/api/styles") }
  select(name: string): Promise<PackProfile> {
    return this.client.json("POST", `/api/styles/${encodeURIComponent(name)}/select`)
  }
  reset(): Promise<PackProfile> { return this.client.json("POST", "/api/styles/reset") }
  file(name: string, path: string, init?: RequestInit): Promise<string> {
    return this.client.textFromInit(`/api/styles/${encodeURIComponent(name)}/files/${path.split("/").map(encodeURIComponent).join("/")}`, init)
  }
}
