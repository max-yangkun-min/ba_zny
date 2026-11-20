import { afterEach, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"

afterEach(() => vi.unstubAllGlobals())

const client = new BladeClient({ baseUrl: "http://localhost:8020", tokenStorage: "memory" })
const files = [new File(["a"], "a.txt"), new File(["b"], "b.txt")]

it.each([
  [403, "当前工作区为只读", "当前工作区为只读"],
  [413, "整批文件超过上传上限", "整批文件超过上传上限"],
  [500, "internal storage path", "上传文件失败"],
])("上传请求返回 %s 时报告请求错误", async (status, detail, message) => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ detail }, { status })))

  await expect(client.sessions.uploadFiles("s1", ".", files)).rejects.toMatchObject({
    name: "BladeApiError",
    status,
    message,
  })
})

it("保留 413 响应中的部分上传结果", async () => {
  const batch = {
    uploaded: ["a.txt"],
    failed: ["b.txt"],
    results: [{ index: 0, path: "a.txt" }, { index: 1, error: "too_large" }],
  }
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(batch, { status: 413 })))

  await expect(client.sessions.uploadFiles("s1", ".", files)).resolves.toEqual(batch)
})
