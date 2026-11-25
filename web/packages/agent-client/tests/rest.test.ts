import { describe, expect, it } from "vitest"
import { extractErrorDetail } from "../src/rest"

describe("extractErrorDetail", () => {
  it.each([
    [{ detail: "具体原因", message: "兜底" }, "具体原因"],
    [{ detail: { user_message: "用户提示", message: "详情" }, error: "兜底" }, "用户提示"],
    [{ detail: { user_message: " ", message: "详情" } }, "详情"],
    [{ detail: [{ loc: ["body"], msg: "缺少字段" }], message: "兜底" }, "缺少字段"],
    [{ detail: [{}], error: { message: "服务失败" }, message: "兜底" }, "服务失败"],
    [{ error: "服务失败", message: "兜底" }, "服务失败"],
    [{ detail: null, error: { message: "" }, message: "请求失败" }, "请求失败"],
  ])("从 JSON 错误中按优先级提取原因 (%j)", async (body, expected) => {
    const response = new Response(JSON.stringify(body), {
      status: 422,
      headers: { "Content-Type": "application/problem+json; charset=utf-8" },
    })
    await expect(extractErrorDetail(response)).resolves.toBe(expected)
    await expect(response.json()).resolves.toEqual(body)
  })

  it("保留非 HTML 的纯文本原因", async () => {
    await expect(extractErrorDetail(new Response("  暂停服务  ", { status: 503 })))
      .resolves.toBe("暂停服务")
  })

  it.each(["<!DOCTYPE html><body>Bad Gateway</body>", "<html><body>Bad Gateway</body></html>"])(
    "将网关错误页面收敛为状态提示",
    async (body) => {
      await expect(extractErrorDetail(new Response(body, { status: 502 })))
        .resolves.toBe("服务返回异常页面（HTTP 502），请稍后重试")
    },
  )
})
