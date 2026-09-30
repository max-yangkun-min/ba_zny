import { describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"
import { BladeApiError } from "../src/rest"

function setup(result: unknown = {}) {
  const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer topic-token")
    return Response.json(result)
  })
  return {
    client: new BladeClient({ baseUrl: "https://blade.example", token: "topic-token", fetchImpl }),
    fetchImpl,
  }
}

describe("主题 REST resource", () => {
  it.each([200, 206])("%i 响应只读取 1 MiB 预览并取消剩余流，忽略 Range 也不会读完整文件", async (status) => {
    const limit = 1024 * 1024
    const total = 100 * limit
    let pulledBytes = 0
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledBytes += 64 * 1024
        controller.enqueue(new Uint8Array(64 * 1024).fill(65))
        if (pulledBytes === total) controller.close()
      },
      cancel,
    }, { highWaterMark: 0 })
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      expect(headers.get("authorization")).toBe("Bearer topic-token")
      expect(headers.get("range")).toBe("bytes=0-1048575")
      return new Response(body, {
        status,
        headers: status === 206 ? { "Content-Range": `bytes 0-${limit - 1}/${total}`, "Content-Type": "text/plain" } : {},
      })
    })
    const client = new BladeClient({ baseUrl: "https://blade.example", token: "topic-token", fetchImpl })
    const result = await client.chatGroups.readAssetPreview("topic", "report.txt")
    expect(result.blob.size).toBe(limit)
    expect(result.truncated).toBe(true)
    expect(pulledBytes).toBe(limit)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it("小文件及空文件预览不标记截断，完整下载不发送 Range 或限制字节数", async () => {
    const full = new Uint8Array(2 * 1024 * 1024).fill(66)
    const fetchImpl = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response("short", { status: 206, headers: { "Content-Range": "bytes 0-4/5", "Content-Type": "text/plain" } }))
      .mockResolvedValueOnce(new Response("", { headers: { "Content-Length": "0" } }))
      .mockResolvedValueOnce(new Response("range not satisfiable", { status: 416, headers: { "Content-Range": "bytes */0" } }))
      .mockResolvedValueOnce(new Response(full))
    const client = new BladeClient({ baseUrl: "https://blade.example", token: "topic-token", fetchImpl })
    const preview = await client.chatGroups.readAssetPreview("topic", "short.txt")
    expect(await preview.blob.text()).toBe("short")
    expect(preview.blob.type).toBe("text/plain")
    expect(preview.truncated).toBe(false)
    const empty = await client.chatGroups.readAssetPreview("topic", "empty.txt")
    expect(empty.blob.size).toBe(0)
    expect(empty.truncated).toBe(false)
    const rejectedEmptyRange = await client.chatGroups.readAssetPreview("topic", "empty.txt")
    expect(rejectedEmptyRange.blob.size).toBe(0)
    expect(rejectedEmptyRange.truncated).toBe(false)
    const downloaded = await client.chatGroups.readAsset("topic", "full.txt")
    expect(downloaded.size).toBe(full.length)
    expect(await downloaded.text()).toBe("B".repeat(full.length))
    expect(new Headers(fetchImpl.mock.calls[3]?.[1]?.headers).has("range")).toBe(false)
  })

  it("单个过大流块只保留预算内字节，调用方中止时取消响应流", async () => {
    const controller = new AbortController()
    const cancel = vi.fn()
    const bodies = [
      new ReadableStream<Uint8Array>({ start(stream) { stream.enqueue(new Uint8Array(2 * 1024 * 1024)) }, cancel }, { highWaterMark: 0 }),
      new ReadableStream<Uint8Array>({ pull(stream) { stream.enqueue(new Uint8Array(1024)); controller.abort() }, cancel }, { highWaterMark: 0 }),
    ]
    const fetchImpl = vi.fn(async () => new Response(bodies.shift()))
    const client = new BladeClient({ baseUrl: "https://blade.example", token: "topic-token", fetchImpl })
    const result = await client.chatGroups.readAssetPreview("topic", "large.txt")
    expect(result.blob.size).toBe(1024 * 1024)
    expect(result.truncated).toBe(true)
    await expect(client.chatGroups.readAssetPreview("topic", "cancelled.txt", controller.signal)).rejects.toMatchObject({ name: "AbortError" })
    expect(cancel).toHaveBeenCalledTimes(2)
  })

  it("保留 chat-groups 路径，并带身份发送成员与任务修改", async () => {
    const { client, fetchImpl } = setup([])
    await client.chatGroups.addMembers("a/b", ["person"], "viewer")
    expect(fetchImpl).toHaveBeenLastCalledWith(
      "https://blade.example/api/chat-groups/a%2Fb/members",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ user_ids: ["person"], role: "viewer" }),
      }),
    )
    await client.chatGroups.createTask("topic", {
      title: "报告",
      owner_user_id: "person",
      due_date: "2026-10-02",
      start_agent: true,
    })
    expect(fetchImpl).toHaveBeenLastCalledWith(
      "https://blade.example/api/chat-groups/topic/tasks",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          title: "报告",
          owner_user_id: "person",
          due_date: "2026-10-02",
          start_agent: true,
        }),
      }),
    )
    await client.chatGroups.removeMember("topic", "user/id")
    expect(fetchImpl).toHaveBeenLastCalledWith(
      "https://blade.example/api/chat-groups/topic/members/user%2Fid",
      expect.objectContaining({ method: "DELETE" }),
    )
  })

  it("资产读取、上传、文件夹和会话提交都经过鉴权 client", async () => {
    const { client, fetchImpl } = setup({ file: { path: "资料/报告.txt" } })
    await client.chatGroups.readAsset("topic", "资料/报告.txt")
    expect(String(fetchImpl.mock.calls.at(-1)?.[0])).toBe(
      "https://blade.example/api/chat-groups/topic/assets/file?path=%E8%B5%84%E6%96%99%2F%E6%8A%A5%E5%91%8A.txt",
    )
    await client.chatGroups.uploadAsset(
      "topic",
      new File(["report"], "report.txt"),
      "docs/report.txt",
      "本周总结",
    )
    const uploadInit = fetchImpl.mock.calls.at(-1)?.[1]
    expect(uploadInit?.body).toBeInstanceOf(FormData)
    expect((uploadInit?.body as FormData).get("file")).toBeInstanceOf(File)
    expect((uploadInit?.body as FormData).get("message")).toBe("本周总结")
    expect(String(fetchImpl.mock.calls.at(-1)?.[0])).toBe("https://blade.example/api/chat-groups/topic/assets/upload?path=docs%2Freport.txt")
    expect(new Headers(uploadInit?.headers).get("content-type")).toBeNull()
    await client.chatGroups.createAssetFolder("topic", "docs")
    expect(fetchImpl).toHaveBeenLastCalledWith(
      "https://blade.example/api/chat-groups/topic/assets/folders",
      expect.objectContaining({ method: "POST", body: '{"path":"docs"}' }),
    )
    await client.chatGroups.submitSessionAsset({
      session_id: "own-session",
      path: "report.txt",
      target_path: "docs/report.txt",
      message: "完成",
    })
    expect(fetchImpl).toHaveBeenLastCalledWith(
      "https://blade.example/api/topic-agent/files/submit",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          session_id: "own-session",
          path: "report.txt",
          target_path: "docs/report.txt",
          message: "完成",
        }),
      }),
    )
  })

  it("助手启动失败保留结构化响应和可理解的错误，不自动重复创建任务", async () => {
    const detail = {
      message: "任务已添加，但助手没能开始，请稍后在对话里手动处理",
      task: { id: "retained", status: "todo" },
    }
    const fetchImpl = vi.fn(async () => Response.json({ detail }, { status: 502 }))
    const client = new BladeClient({ baseUrl: "https://blade.example", token: "topic-token", fetchImpl })
    const error = await client.chatGroups
      .createTask("topic", { title: "task", owner_user_id: "owner", start_agent: true })
      .catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(BladeApiError)
    expect((error as Error).message).toBe(detail.message)
    expect(await (error as BladeApiError).response.json()).toEqual({ detail })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})
