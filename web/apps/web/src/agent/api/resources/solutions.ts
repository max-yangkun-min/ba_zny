import type { BizRole, Solution } from "../../types/solution"
import type { BladeClient } from "@blade-hq/agent-client"
import type {
  ExistingSolutionRef,
  PreparedSolution,
  PublishedSolutionRef,
  TextFile,
} from "@blade-hq/agent-client/internal"

export type ExportedSolutionFile = {
  blob: Blob
  filename: string
}

export class SolutionsResource {
  constructor(private client: BladeClient) {}

  async fetchSolutions(): Promise<Solution[]> {
    const payload = await this.client.json<Solution[] | { items?: Solution[] }>("GET", "/api/solutions")
    if (Array.isArray(payload)) {
      return payload
    }
    return Array.isArray(payload.items) ? payload.items : []
  }

  async prepareFromFiles(files: TextFile[]): Promise<PreparedSolution> {
    const payload = await this.client.json(
      "POST",
      "/api/session-assets/solutions",
      { files },
    )
    return toPreparedSolution(payload)
  }

  async ensureFromRegistry(registryId: string): Promise<ExistingSolutionRef> {
    const payload = await this.client.json<{
      solution_id?: string
      solutionId?: string
      registry_id?: string
    }>(
      "POST",
      "/api/solutions/ensure-from-registry",
      { registry_id: registryId },
    )
    return {
      kind: "existing",
      solutionId: payload.registry_id ?? registryId,
    }
  }

  fetchSolutionFile(solutionId: string, filePath: string): Promise<string> {
    return this.client.text(
      "GET",
      `/api/solutions/${encodeURIComponent(solutionId)}/files/${encodeURIComponent(filePath)}`,
    )
  }

  fetchLatestSolutionFile(
    solutionRef: PublishedSolutionRef,
    filePath: string,
  ): Promise<string> {
    return this.client.textFromInit("/api/solutions/latest-file", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ solution_ref: solutionRef, file_path: filePath }),
    })
  }

  fetchSessionSolutionFile(sessionId: string, filePath: string): Promise<string> {
    return this.client.text(
      "GET",
      `/api/sessions/${encodeURIComponent(sessionId)}/solution-files/${encodeURIComponent(filePath)}`,
    )
  }

  async fetchSolutionBizRoles(solutionId: string, userId?: string): Promise<BizRole[]> {
    const params = new URLSearchParams()
    if (userId) {
      params.set("user_id", userId)
    }
    const suffix = params.toString() ? `?${params.toString()}` : ""
    const payload = await this.client.json<{ items?: BizRole[] }>(
      "GET",
      `/api/solutions/${encodeURIComponent(solutionId)}/biz-roles${suffix}`,
    )
    return Array.isArray(payload.items) ? payload.items : []
  }

  async exportSolution(sessionId: string): Promise<ExportedSolutionFile> {
    const response = await this.client.responseFromInit(
      `/api/sessions/${encodeURIComponent(sessionId)}/solution-package`,
      { method: "POST" },
    )
    const filename =
      parseContentDispositionFilename(response.headers.get("content-disposition")) ??
      `${sessionId}.zip`
    const blob = await response.blob()
    return { blob, filename }
  }

  publishSolution(
    sessionId: string,
    org: string,
    name: string,
    overwrite = true,
  ): Promise<{ success: boolean; solution_id: string; message: string }> {
    return this.client.json(
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/solution-publish`,
      { org, name, overwrite },
    )
  }
}

function toPreparedSolution(payload: unknown): PreparedSolution {
  const data = isRecord(payload) ? payload : {}
  const roles = Array.isArray(data.roles)
    ? data.roles.filter((role): role is string => typeof role === "string")
    : []
  return {
    kind: "prepared",
    assetId: stringField(data, "assetId") ?? stringField(data, "asset_id") ?? "",
    solutionId: stringField(data, "solutionId") ?? stringField(data, "solution_id") ?? "",
    roles,
    expiresAt: stringField(data, "expiresAt") ?? stringField(data, "expires_at") ?? "",
  }
}

function stringField(data: Record<string, unknown>, key: string): string | null {
  const value = data[key]
  return typeof value === "string" ? value : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null
  const starMatch = header.match(/filename\*\s*=\s*[^']*''([^;]+)/i)
  if (starMatch) {
    try {
      return decodeURIComponent(starMatch[1].trim())
    } catch {
    }
  }
  const plainMatch = header.match(/filename\s*=\s*"([^"]+)"/i) ??
    header.match(/filename\s*=\s*([^;]+)/i)
  if (plainMatch) {
    return plainMatch[1].trim().replace(/^"|"$/g, "")
  }
  return null
}
