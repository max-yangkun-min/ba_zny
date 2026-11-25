import { describe, expect, it } from "vitest"
import { DEFAULT_AGENT_APPEARANCE } from "@/agent/api/public-config"
import { applyAgentAppearance, getSceneSessionTitle, resolveAppScene } from "./app-scene"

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

  it("applies configurable identities only to the dedicated Agent scenes", () => {
    const appearance = {
      ...DEFAULT_AGENT_APPEARANCE,
      softwareFactoryTitle: "应用工坊",
      softwareFactoryLogoUrl: "/api/config/public/assets/software_factory_logo_url?v=factory-1",
      skillEditorTitle: "技能工坊",
      skillEditorLogoUrl: "/api/config/public/assets/skill_editor_logo_url?v=skill-1",
    }

    expect(applyAgentAppearance(resolveAppScene("/projects"), appearance)).toMatchObject({
      title: "应用工坊",
      icon: "/api/config/public/assets/software_factory_logo_url?v=factory-1",
    })
    expect(applyAgentAppearance(resolveAppScene("/studio/skill-editor"), appearance)).toMatchObject({
      title: "技能工坊",
      icon: "/api/config/public/assets/skill_editor_logo_url?v=skill-1",
    })
    expect(applyAgentAppearance(resolveAppScene("/chat"), appearance)).toEqual(
      resolveAppScene("/chat"),
    )
  })

  it("brands the default skill development session title and keeps custom titles", () => {
    expect(getSceneSessionTitle("skill_editor", "Skill Editor", "技能工坊")).toBe("技能工坊")
    expect(getSceneSessionTitle("skill_editor", "技能开发", "技能工坊")).toBe("技能工坊")
    expect(getSceneSessionTitle("skill_editor", "自定义标题", "技能工坊")).toBe("自定义标题")
    expect(getSceneSessionTitle("general_chat", "技能开发", "技能工坊")).toBe("技能开发")
  })
})
