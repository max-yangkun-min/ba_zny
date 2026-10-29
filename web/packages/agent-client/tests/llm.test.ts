import { expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"

it("forwards a single completion with auth and preserves tool calls", async () => {
  const response = { id: "c1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "title", arguments: '{"showInActivities":false}' } }] } }] }
  const fetcher = vi.fn(async () => new Response(JSON.stringify(response), { headers: { "Content-Type": "application/json" } }))
  const client = new BladeClient({ baseUrl: "https://ba.test", token: "token", tokenStorage: "memory", fetchImpl: fetcher })
  const body = { model: "m", messages: [{ role: "user", content: "记住" }], tools: [{ type: "function" as const, function: { name: "title", parameters: { type: "object" } } }] }
  expect(await client.llm.chat.completions.create(body)).toEqual(response)
  expect(fetcher).toHaveBeenCalledTimes(1)
  const [url, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit]
  expect(url).toBe("https://ba.test/api/llm/chat/completions")
  expect(new Headers(options.headers).get("authorization")).toBe("Bearer token")
  expect(JSON.parse(options.body as string)).toEqual(body)
})
