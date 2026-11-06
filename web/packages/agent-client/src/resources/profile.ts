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
}
export interface PackManifest {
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

export class PacksResource {
  readonly records: PackRecordsResource
  constructor(private readonly client: BladeClient) { this.records = new PackRecordsResource(client) }
  sessionByTag(name: string, tag: string, init?: RequestInit): Promise<{ session_id: string }> {
    return this.client.jsonFromInit(`/api/packs/${encodeURIComponent(name)}/sessions/by-tag?${new URLSearchParams({ tag })}`, init)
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
  reset(): Promise<PackProfile> { return this.client.json("POST", "/api/packs/reset") }
  file(name: string, path: string, init?: RequestInit): Promise<string> {
    return this.client.textFromInit(`/api/packs/${encodeURIComponent(name)}/files/${path.split("/").map(encodeURIComponent).join("/")}`, init)
  }
}
