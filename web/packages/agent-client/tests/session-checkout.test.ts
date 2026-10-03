import { describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"

const warning = "历史已回溯，文件快照整理未完成，请刷新后检查当前文件。"
const committed = {
  id: "session-1",
  content: "恢复这条消息",
  position: "before",
  mode: "both",
  files_restored: true,
  linear: true,
  history_committed: true,
  file_checkpoint_cleanup_failed: true,
  warning,
}

describe("检查点恢复成功后的文件快照提示", () => {
  it("checkout 保留 HTTP 200 的已提交结果和警告，不重试历史恢复", async () => {
    const fetchImpl = vi.fn(async () => Response.json(committed))
    const client = new BladeClient({ baseUrl: "https://blade.example", token: "token", fetchImpl })

    await expect(client.sessions.checkoutSession("session-1", "checkpoint-1", "before", "both", true))
      .resolves.toEqual(committed)
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      "https://blade.example/api/sessions/session-1/checkout",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ checkpoint_id: "checkpoint-1", position: "before", mode: "both", linear: true }),
      }),
    )
  })

  it("rewind 保留窄返回值及警告字段，不泄漏 checkout 专属字段", async () => {
    const fetchImpl = vi.fn(async () => Response.json(committed))
    const client = new BladeClient({ baseUrl: "https://blade.example", token: "token", fetchImpl })

    await expect(client.sessions.rewindSession("session-1", "checkpoint-1")).resolves.toEqual({
      id: committed.id,
      content: committed.content,
      history_committed: true,
      file_checkpoint_cleanup_failed: true,
      warning,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("普通 rewind 成功仍只返回 id 和 content", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ id: "session-1", content: "消息", position: "before" }))
    const client = new BladeClient({ baseUrl: "https://blade.example", token: "token", fetchImpl })

    await expect(client.sessions.rewindSession("session-1", "checkpoint-1"))
      .resolves.toStrictEqual({ id: "session-1", content: "消息" })
  })
})
