import { describe, expect, it } from "vitest"
import type { BladeClient } from "@blade-hq/agent-client"
import { RegistryResource, REGISTRY_PREFIX } from "./registry"

describe("REGISTRY_PREFIX", () => {
  it("落在 nginx 会转发给后端的 /api/ 之下", () => {
    expect(REGISTRY_PREFIX.startsWith("/api/")).toBe(true)
  })
})


it("知识库列表跨过 200 份仍完整读取，并保留调用方取消信号", async () => {
  const documents = Array.from({ length: 201 }, (_, id) => ({ id }))
  const requests: string[] = []
  const signal = new AbortController().signal
  const client = { jsonFromInit: async (path: string, init?: RequestInit) => {
    expect(init?.signal).toBe(signal)
    requests.push(path)
    const params = new URL(path, "https://test.invalid").searchParams
    const offset = Number(params.get("offset"))
    const limit = Number(params.get("limit"))
    return documents.slice(offset, offset + limit)
  } } as unknown as BladeClient
  const resource = new RegistryResource(client)
  expect(await resource.knowledgeApi.listDocuments(4, { signal })).toEqual(documents)
  expect(requests).toEqual(["/api/registry/kb/4/documents?offset=0&limit=200", "/api/registry/kb/4/documents?offset=200&limit=200"])
})
