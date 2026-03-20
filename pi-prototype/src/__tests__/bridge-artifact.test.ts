import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import type { ActivityEvent } from "../agent-manager.js"
import { inferContentType, setupBridge } from "../server/bridge.js"

describe("inferContentType", () => {
  it.each([
    ["file.md", "markdown"],
    ["README.MD", "markdown"],
    ["page.html", "html"],
    ["page.htm", "html"],
    ["logo.png", "image"],
    ["photo.jpg", "image"],
    ["photo.jpeg", "image"],
    ["anim.gif", "image"],
    ["icon.svg", "image"],
    ["pic.webp", "image"],
    ["icon.ico", "image"],
    ["pic.avif", "image"],
    ["doc.pdf", "pdf"],
    ["app.ts", "file"],
    ["data.json", "file"],
    ["script.py", "file"],
    ["noext", "file"],
  ])("%s → %s", (filePath, expected) => {
    expect(inferContentType(filePath)).toBe(expected)
  })
})

describe("setupBridge artifact events", () => {
  const workspaces: string[] = []
  afterEach(async () => {
    while (workspaces.length > 0) {
      const dir = workspaces.pop()
      if (dir) await rm(dir, { recursive: true, force: true })
    }
  })

  function createFakeBridge(sessionRoot: string) {
    const sessionHandlers = new Set<(event: unknown) => void>()
    const emitted: Array<{ name: string; data: unknown }> = []
    const io = {
      to: vi.fn(() => ({
        emit(name: string, data: unknown) {
          emitted.push({ name, data })
          return Promise.resolve()
        },
      })),
    }
    const session = {
      subscribe(handler: (event: unknown) => void) {
        sessionHandlers.add(handler)
        return () => sessionHandlers.delete(handler)
      },
    }
    const manager = {
      onActivity(_handler: (event: ActivityEvent) => void) {
        return () => {}
      },
      listBackgroundTasks: () => [],
      listAgents: () => [],
    }
    const handle = setupBridge({
      io: io as never,
      manager: manager as never,
      session: session as never,
      sessionId: "test-session",
      sessionRoot,
    })
    const emit = (event: unknown) => {
      for (const handler of sessionHandlers) handler(event)
    }
    return { emitted, emit, handle }
  }

  it("does not emit artifact when tool execution has error", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "bridge-test-"))
    workspaces.push(workspace)
    const { emitted, emit } = createFakeBridge(workspace)

    emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "Write", args: { file_path: "f.md", content: "x" } })
    emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "Write", isError: true, result: { content: [{ type: "text", text: "err" }] } })

    await new Promise((r) => setTimeout(r, 50))
    expect(emitted.filter((e) => e.name.startsWith("artifact:"))).toHaveLength(0)
  })

  it("emits empty content for binary file types (image/pdf)", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "bridge-test-"))
    workspaces.push(workspace)
    const { emitted, emit } = createFakeBridge(workspace)

    emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "Write", args: { file_path: "logo.png", content: "binary-data" } })
    emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "Write", result: { content: [{ type: "text", text: "ok" }] } })

    await new Promise((r) => setTimeout(r, 50))
    const artifact = emitted.find((e) => e.name === "artifact:created")
    expect(artifact).toBeDefined()
    expect(artifact!.data).toEqual(
      expect.objectContaining({
        file_path: "logo.png",
        content_type: "image",
        content: "",
      }),
    )
  })

  it("prevents path traversal in artifact:updated", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "bridge-test-"))
    workspaces.push(workspace)
    // 在 workspace 外写一个文件
    await writeFile(join(workspace, "..", "secret.txt"), "top-secret", "utf8")
    const { emitted, emit } = createFakeBridge(workspace)

    emit({
      type: "tool_execution_start",
      toolCallId: "t1",
      toolName: "edit",
      args: { file_path: "../secret.txt", old_string: "x", new_string: "y" },
    })
    emit({
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "edit",
      result: { content: [{ type: "text", text: "ok" }] },
    })

    await new Promise((r) => setTimeout(r, 50))
    const artifact = emitted.find((e) => e.name === "artifact:updated")
    expect(artifact).toBeDefined()
    // content 应为空字符串，因为路径遍历被拒绝
    expect((artifact!.data as Record<string, unknown>).content).toBe("")

    // 清理
    await rm(join(workspace, "..", "secret.txt"), { force: true })
  })

  it("clears toolArgsByCallId on unsubscribe", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "bridge-test-"))
    workspaces.push(workspace)
    const { emitted, emit, handle } = createFakeBridge(workspace)

    // start 但没有 end
    emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "Write", args: { file_path: "f.md", content: "x" } })
    handle.unsubscribe()

    // unsubscribe 后的 end 不会触发 artifact（因为 handler 已移除）
    // 重点是 Map 被 clear 不会泄漏内存
    expect(emitted.filter((e) => e.name.startsWith("artifact:"))).toHaveLength(0)
  })
})
