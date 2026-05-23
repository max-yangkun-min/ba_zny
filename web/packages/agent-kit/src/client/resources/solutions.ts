import type { BizRole, Solution } from "../../react/types/solution"
import type { BladeClient } from "../blade-client"

export class SolutionsResource {
  constructor(private client: BladeClient) {}

  async fetchSolutions(): Promise<Solution[]> {
    const payload = await this.client.json<Solution[] | { items?: Solution[] }>("GET", "/api/solutions")
    if (Array.isArray(payload)) {
      return payload
    }
    return Array.isArray(payload.items) ? payload.items : []
  }

  fetchSolutionFile(solutionId: string, filePath: string): Promise<string> {
    return this.client.text(
      "GET",
      `/api/solutions/${encodeURIComponent(solutionId)}/files/${encodeURIComponent(filePath)}`,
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
}
