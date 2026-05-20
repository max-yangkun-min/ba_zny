export type NavItem = {
  label: string
  target: string
  icon?: string
}

export type NavGroup = {
  id: string
  label: string
  icon?: string
  defaultOpen?: boolean
  items: NavItem[]
}

export type IntegrationBridge = {
  allowedOrigin: string
  capabilities?: string[]
  handshakeTimeoutMs?: number
}

export type IntegrationConfig = {
  baseUrl: string
  bridge?: IntegrationBridge
}

export type WorkspaceNav = {
  version: "1"
  integrations: Record<string, IntegrationConfig>
  groups: NavGroup[]
}

export function parseWorkspaceNav(value: unknown): {
  nav?: WorkspaceNav
  errors: string[]
} {
  const errors: string[] = []

  if (!value || typeof value !== "object") {
    return { errors: ["workspace-nav.json 根必须是对象"] }
  }
  const obj = value as Record<string, unknown>

  if (obj.version !== "1") {
    errors.push(`不支持的 version：${String(obj.version)}`)
  }

  const integrations = parseIntegrations(obj.integrations, errors)
  const groups = parseGroups(obj.groups, integrations, errors)

  if (errors.length > 0) return { errors }
  return { nav: { version: "1", integrations, groups }, errors: [] }
}

function parseIntegrations(
  raw: unknown,
  errors: string[],
): Record<string, IntegrationConfig> {
  const out: Record<string, IntegrationConfig> = {}
  if (raw === undefined || raw === null) return out
  if (typeof raw !== "object" || Array.isArray(raw)) {
    errors.push("integrations 必须是对象")
    return out
  }
  for (const [id, cfg] of Object.entries(raw)) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id)) {
      errors.push(`integration id 非法：${id}`)
      continue
    }
    if (!cfg || typeof cfg !== "object") {
      errors.push(`integrations[\"${id}\"] 必须是对象`)
      continue
    }
    const c = cfg as Record<string, unknown>
    const baseUrl = c.baseUrl
    if (typeof baseUrl !== "string" || !/^https?:\/\//.test(baseUrl)) {
      errors.push(`integrations[\"${id}\"].baseUrl 必须是 http(s) URL`)
      continue
    }
    out[id] = {
      baseUrl,
      bridge: parseBridge(c.bridge),
    }
  }
  return out
}

function parseBridge(raw: unknown): IntegrationBridge | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined
  }
  const b = raw as Record<string, unknown>
  const allowedOrigin =
    typeof b.allowedOrigin === "string"
      ? b.allowedOrigin
      : typeof b.allowed_origin === "string"
        ? b.allowed_origin
        : ""
  const capabilities = Array.isArray(b.capabilities)
    ? b.capabilities.filter((item): item is string => typeof item === "string")
    : undefined
  const handshakeTimeoutMs =
    typeof b.handshakeTimeoutMs === "number"
      ? b.handshakeTimeoutMs
      : typeof b.handshake_timeout_ms === "number"
        ? b.handshake_timeout_ms
        : undefined
  return {
    allowedOrigin,
    capabilities,
    handshakeTimeoutMs,
  }
}

function parseGroups(
  raw: unknown,
  integrations: Record<string, IntegrationConfig>,
  errors: string[],
): NavGroup[] {
  if (!Array.isArray(raw)) {
    errors.push("groups 必须是数组")
    return []
  }
  const out: NavGroup[] = []
  const seenIds = new Set<string>()
  for (let groupIndex = 0; groupIndex < raw.length; groupIndex += 1) {
    const group = raw[groupIndex]
    const path = `groups[${groupIndex}]`
    if (!group || typeof group !== "object") {
      errors.push(`${path} 必须是对象`)
      continue
    }
    const source = group as Record<string, unknown>
    const id = typeof source.id === "string" ? source.id : ""
    const label = typeof source.label === "string" ? source.label : ""
    if (!id) {
      errors.push(`${path}.id 必填`)
      continue
    }
    if (seenIds.has(id)) {
      errors.push(`${path}.id 重复：${id}`)
      continue
    }
    seenIds.add(id)
    if (!label) {
      errors.push(`${path}.label 必填`)
      continue
    }
    const items = parseItems(source.items, path, integrations, errors)
    out.push({
      id,
      label,
      icon: typeof source.icon === "string" ? source.icon : undefined,
      defaultOpen: typeof source.defaultOpen === "boolean" ? source.defaultOpen : undefined,
      items,
    })
  }
  return out
}

function parseItems(
  raw: unknown,
  groupPath: string,
  integrations: Record<string, IntegrationConfig>,
  errors: string[],
): NavItem[] {
  if (!Array.isArray(raw)) return []
  const items: NavItem[] = []
  for (let itemIndex = 0; itemIndex < raw.length; itemIndex += 1) {
    const item = raw[itemIndex]
    const path = `${groupPath}.items[${itemIndex}]`
    if (!item || typeof item !== "object") {
      errors.push(`${path} 必须是对象`)
      continue
    }
    const source = item as Record<string, unknown>
    const label = typeof source.label === "string" ? source.label : ""
    const target = typeof source.target === "string" ? source.target : ""
    if (!label) {
      errors.push(`${path}.label 必填`)
      continue
    }
    if (!target) {
      errors.push(`${path}.target 必填`)
      continue
    }
    const integrationId = parseIntegrationRef(target)
    if (integrationId !== null && !integrations[integrationId]) {
      errors.push(`${path}.target 引用未定义的 integration \"${integrationId}\"`)
      continue
    }
    items.push({
      label,
      target,
      icon: typeof source.icon === "string" ? source.icon : undefined,
    })
  }
  return items
}

export function parseIntegrationRef(target: string): string | null {
  const match = /^integration:([^/]+)(?:\/(.*))?$/.exec(target)
  return match ? match[1] : null
}

export function parseIntegrationTarget(
  target: string,
): { integrationId: string; path: string } | null {
  const match = /^integration:([^/]+)(?:\/(.*))?$/.exec(target)
  if (!match) return null
  return { integrationId: match[1], path: match[2] ?? "" }
}
