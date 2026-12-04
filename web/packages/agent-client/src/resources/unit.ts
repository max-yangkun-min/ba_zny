import type { BladeClient } from "../blade-client"
import type { MiniappSummary, PackManifest, StyleAppearance } from "./profile"

export interface UnitLocks {
  style?: boolean
  hidden?: string[]
}

export interface UnitPackageFile {
  manifest: PackManifest
  files?: Record<string, string>
}

export interface SkinHiddenGroup {
  region: "nav" | "right" | "composer" | "sidebar"
  entries: { id: string; title: string }[]
}

export interface AdminSkinSummary {
  name: string
  title: string
  version: string
  summary: string
  preview: string
  source: "builtin" | "style"
  hidden: string[]
  hidden_groups: SkinHiddenGroup[]
  in_use: number
}

export interface SkinUploadPreview {
  name: string
  title: string
  hidden: string[]
  hidden_groups: SkinHiddenGroup[]
  ignored: string[]
  appearance: StyleAppearance
}

export interface MiniappUploadPreview extends MiniappSummary {
  added_permissions?: NonNullable<MiniappSummary["permissions"]>
  summary?: string
  builtin: boolean
  persona?: string
  collections: string[]
  triggers: string[]
  has_commands: boolean
  warnings: string[]
  secret_origins?: Record<string, string[]>
  previous_http?: { url: string; methods: string[]; headers?: Record<string, string> }[]
  http?: { url: string; methods: string[]; headers?: Record<string, string> }[]
  secrets?: string[]
}

export interface UnitOverview {
  miniapps?: MiniappUploadPreview[]
  settings: PackManifest
  version: string
  paused: boolean
  warnings: string[]
  styles: AdminSkinSummary[]
  brand_settings_url?: string
}

export interface UnitDelivery {
  format: "blade-unit/1"
  unit: Omit<PackManifest, "version"> & { version?: string }
  styles: UnitPackageFile[]
  miniapps: UnitPackageFile[]
}

export interface DeliveryChanges {
  added: string[]
  removed: string[]
  changed: string[]
}

export interface UnitImportPreview {
  entries: DeliveryChanges
  copy: DeliveryChanges
  styles: DeliveryChanges
  miniapps: DeliveryChanges
  miniapp_permissions?: MiniappUploadPreview[]
  warnings: string[]
}

export type UnitPatch = Partial<Pick<PackManifest, "default_style" | "locks" | "strings" | "layout" | "components" | "styles" | "miniapps" | "home" | "skills_market_and_mine">>

const unitPath = "/api/admin/unit"

export class UnitResource {
  constructor(private readonly client: BladeClient) {}

  get(init?: RequestInit): Promise<UnitOverview> {
    return this.client.jsonFromInit(unitPath, init)
  }

  patch(input: UnitPatch, version?: string, init?: RequestInit): Promise<{ ok: boolean }> {
    const headers = new Headers(init?.headers)
    if (version !== undefined) headers.set("If-Match", JSON.stringify(version))
    return this.client.jsonFromInit(unitPath, {
      ...init,
      method: "PATCH",
      headers,
      body: JSON.stringify(input),
    })
  }

  pause(init?: RequestInit): Promise<{ ok: boolean }> {
    return this.client.jsonFromInit(`${unitPath}/pause`, { ...init, method: "POST" })
  }

  resume(init?: RequestInit): Promise<{ ok: boolean }> {
    return this.client.jsonFromInit(`${unitPath}/resume`, { ...init, method: "POST" })
  }

  export(): Promise<UnitDelivery> {
    return this.client.json("GET", `${unitPath}/export`)
  }

  previewImport(input: UnitDelivery | string, init?: RequestInit): Promise<UnitImportPreview> {
    return this.client.jsonFromInit(`${unitPath}/import?dry_run=1`, { ...init, method: "POST", body: typeof input === "string" ? input : JSON.stringify(input) })
  }

  import(input: UnitDelivery | string, init?: RequestInit): Promise<{ ok: boolean }> {
    return this.client.jsonFromInit(`${unitPath}/import`, { ...init, method: "POST", body: typeof input === "string" ? input : JSON.stringify(input) })
  }
}

const adminStylesPath = "/api/admin/styles"

export class UnitStylesResource {
  constructor(private readonly client: BladeClient) {}

  preview(input: UnitPackageFile | string, init?: RequestInit): Promise<SkinUploadPreview> {
    return this.client.jsonFromInit(`${adminStylesPath}?dry_run=1`, { ...init, method: "POST", body: typeof input === "string" ? input : JSON.stringify(input) })
  }

  upload(input: UnitPackageFile | string, init?: RequestInit): Promise<{ ok: boolean }> {
    return this.client.jsonFromInit(adminStylesPath, { ...init, method: "POST", body: typeof input === "string" ? input : JSON.stringify(input) })
  }

  remove(name: string, init?: RequestInit): Promise<{ ok: boolean }> {
    return this.client.jsonFromInit(`${adminStylesPath}/${encodeURIComponent(name)}`, { ...init, method: "DELETE" })
  }
}

const adminMiniappsPath = "/api/admin/miniapps"

export class UnitMiniappsResource {
  secrets(name: string, init?: RequestInit): Promise<Record<string, "unfilled" | "filled" | "changed">> {
    return this.client.jsonFromInit(`${adminMiniappsPath}/${encodeURIComponent(name)}/secrets`, init)
  }
  setSecret(name: string, key: string, value: string, origins: string[], init?: RequestInit): Promise<Record<string, "unfilled" | "filled" | "changed">> {
    return this.client.jsonFromInit(`${adminMiniappsPath}/${encodeURIComponent(name)}/secrets`, { ...init, method: "PUT", body: JSON.stringify({ name: key, value, origins }) })
  }

  constructor(private readonly client: BladeClient) {}

  preview(input: Blob, init?: RequestInit): Promise<MiniappUploadPreview> {
    return this.client.jsonFromInit(`${adminMiniappsPath}?dry_run=1`, { ...init, method: "POST", headers: { ...Object.fromEntries(new Headers(init?.headers)), "Content-Type": "application/zip" }, body: input })
  }

  upload(input: Blob, init?: RequestInit): Promise<{ ok: boolean }> {
    return this.client.jsonFromInit(adminMiniappsPath, { ...init, method: "POST", headers: { ...Object.fromEntries(new Headers(init?.headers)), "Content-Type": "application/zip" }, body: input })
  }

  remove(name: string, init?: RequestInit): Promise<{ ok: boolean }> {
    return this.client.jsonFromInit(`${adminMiniappsPath}/${encodeURIComponent(name)}`, { ...init, method: "DELETE" })
  }
}
