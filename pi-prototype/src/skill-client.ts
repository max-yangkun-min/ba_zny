import type { SkillClientOptions, SkillContent, SkillMetadata } from "./types.js"
import { isRecord, readBoolean, readString } from "./utils.js"

const DEFAULT_BASE_URL = "http://localhost:8765"

export class SkillClient {
  readonly baseUrl: string

  #fetchImpl: typeof fetch

  constructor(options: SkillClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL)
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  async search(query: string, limit = 10): Promise<SkillMetadata[]> {
    const url = new URL("/skills/search", this.baseUrl)
    url.searchParams.set("q", query)
    url.searchParams.set("limit", String(limit))

    const payload = await this.#requestJson(url)
    return normalizeSkillList(payload)
  }

  async list(): Promise<SkillMetadata[]> {
    const url = new URL("/skills", this.baseUrl)

    try {
      const payload = await this.#requestJson(url)
      const skills = normalizeSkillList(payload)
      if (skills.length > 0) {
        return skills
      }
    } catch (error) {
      if (!(error instanceof SkillClientResponseError) || error.status !== 404) {
        throw error
      }
    }

    return this.search("", 100)
  }

  async getContent(skillId: string): Promise<SkillContent> {
    const encodedId = encodeSkillId(skillId)

    try {
      const payload = await this.#requestJson(new URL(`/skills/${encodedId}`, this.baseUrl))
      return normalizeSkillContent(payload, skillId)
    } catch (error) {
      if (!(error instanceof SkillClientResponseError) || error.status !== 404) {
        throw error
      }
    }

    const fallbackPayload = await this.#requestJson(
      new URL(`/skills/${encodedId}/latest`, this.baseUrl),
    )
    return normalizeSkillContent(fallbackPayload, skillId)
  }

  async download(skillId: string): Promise<ArrayBuffer> {
    const encodedId = encodeSkillId(skillId)
    const response = await this.#fetchImpl(new URL(`/skills/${encodedId}/download`, this.baseUrl), {
      headers: {
        Accept: "application/zip",
      },
    })

    if (!response.ok) {
      throw new SkillClientResponseError(
        `Skill download failed: ${response.status} ${response.statusText}`,
        response.status,
        response.statusText,
      )
    }

    return response.arrayBuffer()
  }

  async #requestJson(url: URL): Promise<unknown> {
    const response = await this.#fetchImpl(url, {
      headers: {
        Accept: "application/json",
      },
    })

    if (!response.ok) {
      throw new SkillClientResponseError(
        `Skill registry request failed: ${response.status} ${response.statusText}`,
        response.status,
        response.statusText,
      )
    }

    return response.json()
  }
}

class SkillClientResponseError extends Error {
  readonly status: number
  readonly statusText: string

  constructor(message: string, status: number, statusText: string) {
    super(message)
    this.name = "SkillClientResponseError"
    this.status = status
    this.statusText = statusText
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`
}

function encodeSkillId(skillId: string): string {
  return skillId
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")
}

function normalizeSkillList(payload: unknown): SkillMetadata[] {
  const candidates = extractSkillCandidates(payload)
  const seen = new Set<string>()
  const skills: SkillMetadata[] = []

  for (const candidate of candidates) {
    const skill = normalizeSkillMetadata(candidate)
    if (!skill || seen.has(skill.id)) {
      continue
    }
    seen.add(skill.id)
    skills.push(skill)
  }

  return skills
}

function normalizeSkillContent(payload: unknown, fallbackId: string): SkillContent {
  const raw = extractContentPayload(payload)
  if (!isRecord(raw)) {
    throw new Error(`Skill '${fallbackId}' returned an invalid payload`)
  }
  const metadata = normalizeSkillMetadata(raw, fallbackId) ?? normalizeFallbackSkill(fallbackId)
  const content =
    readString(raw, "content") ??
    readString(raw, "skill_md") ??
    readString(raw, "skillMd") ??
    readString(raw, "body")

  if (!content) {
    throw new Error(`Skill '${fallbackId}' did not return content`)
  }

  return {
    ...metadata,
    content,
  }
}

function extractSkillCandidates(payload: unknown): unknown[] {
  if (Array.isArray(payload)) {
    return payload
  }

  if (!isRecord(payload)) {
    return []
  }

  if (Array.isArray(payload.results)) {
    return payload.results
  }

  if (Array.isArray(payload.skills)) {
    return payload.skills
  }

  if (Array.isArray(payload.items)) {
    return payload.items
  }

  if (Array.isArray(payload.objects)) {
    return payload.objects.map((item) => {
      if (isRecord(item) && isRecord(item.package)) {
        return item.package
      }
      return item
    })
  }

  return []
}

function extractContentPayload(payload: unknown): unknown {
  if (!isRecord(payload)) {
    return payload
  }

  if (readString(payload, "content") || readString(payload, "skill_md")) {
    return payload
  }

  const latestTag = readNestedString(payload, ["dist-tags", "latest"])
  const versions = payload.versions
  const latestVersion = latestTag && isRecord(versions) ? versions[latestTag] : undefined
  if (latestTag && isRecord(latestVersion)) {
    return {
      ...payload,
      ...latestVersion,
    }
  }

  return payload
}

function normalizeSkillMetadata(raw: unknown, fallbackId?: string): SkillMetadata | null {
  if (!isRecord(raw)) {
    return fallbackId ? normalizeFallbackSkill(fallbackId) : null
  }

  const id =
    readString(raw, "id") ??
    readString(raw, "name") ??
    readNestedString(raw, ["package", "name"]) ??
    fallbackId

  if (!id) {
    return null
  }

  const name = readString(raw, "name") ?? id
  const dirName = readString(raw, "dirName") ?? readString(raw, "dir_name") ?? id

  return {
    id,
    name,
    description:
      readString(raw, "description") ?? readNestedString(raw, ["package", "description"]) ?? "",
    dirName,
    hasMcpTools:
      readBoolean(raw, "hasMcpTools") ??
      readBoolean(raw, "has_mcp_tools") ??
      readBoolean(raw, "hasTools") ??
      readBoolean(raw, "has_tools") ??
      Boolean(readString(raw, "mcpUrl") ?? readString(raw, "mcp_url")),
    local: readBoolean(raw, "local"),
    path: readString(raw, "path"),
    references: readStringArray(raw, "references"),
  }
}

function normalizeFallbackSkill(skillId: string): SkillMetadata {
  return {
    id: skillId,
    name: skillId,
    description: "",
    dirName: skillId,
    hasMcpTools: false,
  }
}

function readNestedString(record: Record<string, unknown>, path: string[]): string | undefined {
  let current: unknown = record
  for (const key of path) {
    if (!isRecord(current)) {
      return undefined
    }
    current = current[key]
  }
  return typeof current === "string" && current.length > 0 ? current : undefined
}

function readStringArray(record: Record<string, unknown>, key: string): string[] | undefined {
  const value = record[key]
  if (!Array.isArray(value)) {
    return undefined
  }

  const strings = value.filter((item): item is string => typeof item === "string")
  return strings.length > 0 ? strings : undefined
}
