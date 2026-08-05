import { describe, expect, it } from "vitest"
import { resolveAppScene } from "./app-scene"

describe("resolveAppScene", () => {
  it("recognizes skill editor entries", () => {
    for (const path of [
      "/studio/skill-editor",
      "/studio/skill-editor/anything",
      "/sol/skill_editor/sess/abc-123",
    ]) {
      expect(resolveAppScene(path).id).toBe("skill-editor")
    }
  })

  it("recognizes software factory entries", () => {
    for (const path of [
      "/projects",
      "/projects/new",
      "/projects/templates/tpl-1",
      "/p/proj-1",
      "/p/proj-1/chat/sess-1",
      "/studio/app-dev",
      "/agent-board/proj-1/chat/sess-1",
      // 草稿会话在关联出项目之前一直停在这条路由上
      "/sol/app-dev/sess/abc-123",
    ]) {
      expect(resolveAppScene(path).id).toBe("software-factory")
    }
  })

  it("falls back to the assistant scene", () => {
    for (const path of [
      "/",
      "/chat",
      "/chat/sess-1",
      "/plan-dev",
      "/memories",
      "/sol/general_chat/sess/abc-123",
      // 前缀相同但不是同一路由，不能误判成软件工厂
      "/projectsomething",
      "/plan-dev/detail",
    ]) {
      expect(resolveAppScene(path).id).toBe("assistant")
    }
  })

  it("gives every scene its own title and icon", () => {
    const scenes = ["/chat", "/studio/skill-editor", "/projects"].map(resolveAppScene)
    expect(new Set(scenes.map((scene) => scene.title)).size).toBe(3)
    expect(new Set(scenes.map((scene) => scene.icon)).size).toBe(3)
  })
})
