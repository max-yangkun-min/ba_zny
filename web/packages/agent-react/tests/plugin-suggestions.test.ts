import { describe, expect, it, vi } from "vitest"
import type { BladeClient, PluginRef } from "@blade-hq/agent-client"
import { getPluginSuggestionItems, pluginRefsForSend } from "../src/rich-input/lib/plugin-suggestions"
import { resetInputCaches } from "../src/chat/runtime/input-cache-reset"

const refs: PluginRef[] = [{ provider: "plugin", plugin: "library", server: "main", id: "travel", label: "差旅制度" }]

describe("plugin selection send semantics", () => {
  it("keeps plain text queueable and preserves explicit clears", () => {
    expect(pluginRefsForSend([], [])).toBeUndefined()
    expect(pluginRefsForSend([], [{ role: "user" }])).toBeUndefined()
    expect(pluginRefsForSend([], [{ role: "user", refs }, { role: "assistant" }])).toEqual([])
    expect(pluginRefsForSend(refs, [])).toEqual(refs)
    expect(pluginRefsForSend([], [{ role: "user", refs }, { role: "user", refs: [] }])).toBeUndefined()
  })

  it("prepares a new cookie identity after the host resets input caches", async () => {
    const catalog = vi.fn().mockResolvedValue({ plugins: [] })
    const client = { token: null, plugins: { catalog }, json: vi.fn().mockResolvedValue({ items: [], errors: [] }) } as unknown as BladeClient
    await getPluginSuggestionItems(client, null, "a", ["directory"])
    await getPluginSuggestionItems(client, null, "ab", ["directory"])
    expect(catalog).toHaveBeenCalledTimes(1)
    resetInputCaches(client)
    await getPluginSuggestionItems(client, null, "a", ["directory"])
    expect(catalog).toHaveBeenCalledTimes(2)
  })
})


it("searches only the new conversation draft and leaves existing sessions authoritative", async () => {
  const catalog = vi.fn().mockResolvedValue({ plugins: [] })
  const json = vi.fn().mockResolvedValue({ items: [], errors: [] })
  const client = { plugins: { catalog }, json } as unknown as BladeClient
  expect(await getPluginSuggestionItems(client, null, "张")).toEqual([])
  expect(await getPluginSuggestionItems(client, null, "张", [])).toEqual([])
  expect(catalog).not.toHaveBeenCalled()
  expect(json).not.toHaveBeenCalled()
  await getPluginSuggestionItems(client, null, "张", ["directory"])
  expect(json).toHaveBeenLastCalledWith("POST", "/api/plugin-mentions/mentions", {
    arguments: { query: "张", cursor: "" }, plugin_selection: ["directory"],
  })
  await getPluginSuggestionItems(client, "conversation", "张", ["other"])
  expect(json).toHaveBeenLastCalledWith("POST", "/api/sessions/conversation/plugin-tools/mentions", {
    arguments: { query: "张", cursor: "" },
  })
})


it("retries failed account preparation without refreshing and shares the next successful preparation", async () => {
  const catalog = vi.fn().mockRejectedValueOnce(new Error("publication unavailable")).mockResolvedValue({ plugins: [] })
  const json = vi.fn().mockResolvedValue({ items: [{ id: "one", label: "候选" }], errors: [] })
  const client = { token: "account", plugins: { catalog }, json } as unknown as BladeClient
  expect((await getPluginSuggestionItems(client, null, "a", ["directory"]))[0]).toMatchObject({ kind: "pluginError" })
  expect(json).not.toHaveBeenCalled()
  const results = await Promise.all(["ab", "abc"].map(query => getPluginSuggestionItems(client, null, query, ["directory"])))
  expect(results.map(items => items[0].kind)).toEqual(["plugin", "plugin"])
  expect(catalog).toHaveBeenCalledTimes(2)
  await getPluginSuggestionItems(client, null, "abcd", ["directory"])
  expect(catalog).toHaveBeenCalledTimes(2)
})
