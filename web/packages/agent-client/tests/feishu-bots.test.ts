import { describe, expect, it, vi } from "vitest"
import { BladeClient, type FeishuBotOperationResult, type FeishuBotReceipt } from "../src/index"

describe("instance Feishu bots", () => {
  it("keeps the owner, original scope and unknown receipt when sending and recovering", async () => {
    const result: FeishuBotOperationResult<FeishuBotReceipt> = {
      ok: true, outcome: "unknown", trace_id: "trace",
      reference_scope: { connection_id: "bot-a", app_id: "app-a" },
      data: { operation_id: "original-op", status: "unknown" },
    }
    const requests: Array<{ path: string; body: unknown }> = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer owner-pat")
      requests.push({ path: new URL(String(input)).pathname, body: JSON.parse(String(init?.body)) })
      return Response.json(result)
    })
    const client = new BladeClient({ baseUrl: "https://ba.example", token: "owner-pat", fetchImpl })
    const reference_scope = { connection_id: "bot-a", app_id: "app-a" }
    const sent = await client.feishuBots.replyMessage("bot-a", { reference_scope, message_id: "om-original", text: "answer", idempotency_key: "publication-fixed" })
    expect(sent).toEqual(result)
    await client.feishuBots.getReceipt("bot-a", { reference_scope, operation_id: sent.data!.operation_id })
    await client.feishuBots.getMessage("bot-a", { reference_scope, message_id: "om-original", chat_id: "oc-original", chat_type: "group" })
    await client.feishuBots.getReceipt("bot-a", { reference_scope, idempotency_key: "publication-fixed" })
    await client.feishuBots.getReceipt<{ file_key: string }>("bot-a", { reference_scope, request_id: "upload-fixed" })
    await client.feishuBots.replyTypedMessage("bot-a", { reference_scope, request_id: "file-reply-fixed", params: { message_id: "om-original" }, data: { msg_type: "file", content: '{"file_key":"file-original"}' } })
    expect(requests).toEqual([
      { path: "/api/feishu/bots/bot-a/operations/message_reply", body: { reference_scope, message_id: "om-original", text: "answer", idempotency_key: "publication-fixed" } },
      { path: "/api/feishu/bots/bot-a/operations/operations_get", body: { reference_scope, operation_id: "original-op" } },
      { path: "/api/feishu/bots/bot-a/operations/messages_get", body: { reference_scope, message_id: "om-original", chat_id: "oc-original", chat_type: "group", identity: "bot" } },
      { path: "/api/feishu/bots/bot-a/operations/operations_get", body: { reference_scope, idempotency_key: "publication-fixed" } },
      { path: "/api/feishu/bots/bot-a/operations/operations_get", body: { reference_scope, request_id: "upload-fixed" } },
      { path: "/api/feishu/bots/bot-a/operations/im_messages_reply", body: { reference_scope, request_id: "file-reply-fixed", params: { message_id: "om-original" }, data: { msg_type: "file", content: '{"file_key":"file-original"}' } } },
    ])
    const missing = { ok: false, outcome: "failed", error: { code: "NOT_FOUND", retryable: false }, reference_scope, trace_id: "receipt-missing" }
    fetchImpl.mockImplementationOnce(async () => Response.json(missing))
    expect(await client.feishuBots.getReceipt("bot-a", { reference_scope, request_id: "missing" })).toEqual(missing)
  })

  it("transfers selected bytes through the instance artifact route", async () => {
    const requests: Array<{ path: string; method: string; body?: BodyInit | null }> = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer owner-pat")
      requests.push({ path: new URL(String(input)).pathname, method: init!.method!, body: init?.body })
      return init?.method === "POST" ? Response.json({ artifact_id: "artifact-fixed" }) : new Response("selected bytes")
    })
    const client = new BladeClient({ baseUrl: "https://ba.example", token: "owner-pat", fetchImpl })
    const artifact = await client.feishuBots.uploadArtifact("bot-b", new Blob(["selected bytes"]), "report.txt", "upload-fixed")
    const form = requests[0].body as FormData
    expect(form.get("request_id")).toBe("upload-fixed")
    expect(await (form.get("file") as Blob).text()).toBe("selected bytes")
    expect(await (await client.feishuBots.downloadArtifact("bot-b", artifact.artifact_id)).text()).toBe("selected bytes")
    expect(requests.map(({ path, method }) => ({ path, method }))).toEqual([
      { path: "/api/feishu/bots/bot-b/files", method: "POST" },
      { path: "/api/feishu/bots/bot-b/files/artifact-fixed", method: "GET" },
    ])
  })
})
