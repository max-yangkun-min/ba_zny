import { solutionIdFromRoute } from "./solution-route"
import type { AgentAppearance } from "@/agent/api/public-config"

/**
 * 入口场景。和 Blade OS 桌面上的三个应用一一对应：智能助手 / 技能开发 / 软件工厂。
 * 同一套 Web 应用被三个桌面图标以不同路由打开，用户需要一眼看出自己在哪个应用里，
 * 所以左上角标识、浏览器标签标题和标签图标都按场景切换。
 */
export type AppSceneId = "assistant" | "skill-editor" | "software-factory"

export interface AppScene {
  id: AppSceneId
  /** 浏览器标签标题，同时也是左上角显示的场景名 */
  title: string
  /** 场景图标，左上角和浏览器标签图标共用同一张图 */
  icon: string
}

export const ASSISTANT_SCENE: AppScene = {
  id: "assistant",
  title: "Blade Agent",
  icon: "/images/scenes/assistant.png",
}

export const SKILL_EDITOR_SCENE: AppScene = {
  id: "skill-editor",
  title: "技能开发",
  icon: "/images/scenes/skill-editor.png",
}

export const SOFTWARE_FACTORY_SCENE: AppScene = {
  id: "software-factory",
  title: "软件工厂",
  icon: "/images/scenes/software-factory.png",
}

export function applyAgentAppearance(scene: AppScene, appearance: AgentAppearance): AppScene {
  if (scene.id === "skill-editor") {
    return {
      ...scene,
      title: appearance.skillEditorTitle,
      icon: appearance.skillEditorLogoUrl,
    }
  }
  if (scene.id === "software-factory") {
    return {
      ...scene,
      title: appearance.softwareFactoryTitle,
      icon: appearance.softwareFactoryLogoUrl,
    }
  }
  return scene
}

/**
 * 两个场景的会话都可能跑在 /sol/:solutionId/sess/:sessionId 上：技能开发的会话一直在
 * 这条路由，软件工厂的草稿会话在关联出项目之前也停在这里（关联后 SolutionShell 才把
 * 它重定向到 /p/:projectId）。所以光看路径前缀不够，还要认 solutionId。
 */
const SKILL_EDITOR_SOLUTION_ID = "skill_editor"
const SOFTWARE_FACTORY_SOLUTION_ID = "app-dev"

const SKILL_EDITOR_PREFIXES = ["/studio/skill-editor"]

const SOFTWARE_FACTORY_PREFIXES = ["/projects", "/p", "/studio/app-dev", "/agent-board"]

/** "/p" 匹配 "/p" 和 "/p/xxx"，但不匹配 "/plan-dev" */
function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

function solutionIdFromPath(pathname: string): string | null {
  const segments = pathname.split("/")
  // ["", "sol", "<solutionId>", ...]
  if (segments[1] !== "sol" || !segments[2]) return null
  return solutionIdFromRoute(segments[2])
}

export function resolveAppScene(pathname: string): AppScene {
  const path = pathname.split("?")[0] ?? pathname
  const solutionId = solutionIdFromPath(path)

  if (
    SKILL_EDITOR_PREFIXES.some((prefix) => matchesPrefix(path, prefix)) ||
    solutionId === SKILL_EDITOR_SOLUTION_ID
  ) {
    return SKILL_EDITOR_SCENE
  }

  if (
    SOFTWARE_FACTORY_PREFIXES.some((prefix) => matchesPrefix(path, prefix)) ||
    solutionId === SOFTWARE_FACTORY_SOLUTION_ID
  ) {
    return SOFTWARE_FACTORY_SCENE
  }

  return ASSISTANT_SCENE
}
