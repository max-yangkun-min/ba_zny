// @vitest-environment jsdom
import type { BladeClient } from "@blade-hq/agent-client"
import { Editor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import { act, createElement, type FunctionComponent, type ReactNode, useState } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { type ChatEnvironment, ChatEnvironmentProvider } from "../../src/chat/runtime/environment"
import { resetInputCaches } from "../../src/chat/runtime/input-cache-reset"
import { SkillMention, skillMentionSuggestionKey } from "../../src/rich-input/extensions/skill-mention"
import { getSkillSuggestions, getSlashSuggestions } from "../../src/rich-input/lib/skill-suggestions"
import { useDismissSkillSuggestionsOnModeChange } from "../../src/rich-input/use-dismiss-skill-suggestions-on-mode-change"

const builtin = { skill_id: "platform", display_name: "Platform", description: "skill", local: true, builtin: true }
const local = { skill_id: "my-skill", display_name: "我的技能", description: "skill", local: true, builtin: false }
const hub = { skill_id: "hub/skill", display_name: "", description: "skill", local: false, builtin: false, installed: true, has_flow: true }

const json = vi.fn(async (_method: string, path: string) => {
  if (path === "/api/skills" || path.endsWith("/skills")) return [builtin, local]
  if (path.startsWith("/api/skills/search")) return { results: [builtin, hub] }
  throw new Error(`unexpected ${path}`)
})
const client = { json } as unknown as BladeClient

const ids = (items: { skillId: string }[]) => items.map((item) => item.skillId)

it.each([null, "session-a"])("首页和会话 %s 空词补全保留本地技能、隐藏内置技能", async (sessionId) => {
  expect(ids(await getSkillSuggestions("", { client, sessionId, renderMode: "normal" }))).toEqual(["my-skill"])
})

it("搜索过滤本地和远程内置项，保留商店技能", async () => {
  expect(ids(await getSkillSuggestions("skill", { client, sessionId: "a", renderMode: "normal" }))).toEqual([
    "my-skill",
    "hub/skill",
  ])
})

it("开发者保留全部，退出后下一次补全隐藏内置项", async () => {
  expect(ids(await getSkillSuggestions("", { client, sessionId: "a", renderMode: "developer" }))).toEqual([
    "platform",
    "my-skill",
  ])
  expect(ids(await getSkillSuggestions("", { client, sessionId: "a", renderMode: "lite" }))).toEqual(["my-skill"])
})

it.each(["normal", "lite", "developer"] as const)("%s 搜索在服务端限额前过滤", async (renderMode) => {
  await getSkillSuggestions("skill", { client, sessionId: "a", renderMode })
  const searches = json.mock.calls.map(([, path]) => path).filter((path) => path.startsWith("/api/skills/search"))
  expect(searches.at(-1)).toContain(`include_builtin=${renderMode === "developer"}`)
})

it("/ 菜单只有技能:固定流程技能带 hasFlow,不再单独请求工作流", async () => {
  json.mockClear()
  const items = await getSlashSuggestions("skill", { client, sessionId: "a", renderMode: "normal" })
  expect(items.every((item) => item.type === "skill")).toBe(true)
  expect(items.map((item) => (item.type === "skill" ? [item.skillId, item.hasFlow] : null))).toEqual([
    ["my-skill", false],
    ["hub/skill", true],
  ])
  expect(json.mock.calls.some(([, path]) => String(path).includes("workflows"))).toBe(false)
})

it("连续输入只让最后一个搜索词去问服务端", async () => {
  json.mockClear()
  const first = getSkillSuggestions("a", { client, sessionId: null, renderMode: "normal" })
  const second = getSkillSuggestions("ab", { client, sessionId: null, renderMode: "normal" })
  await Promise.all([first, second])
  const searches = json.mock.calls.map(([, path]) => path).filter((path) => path.startsWith("/api/skills/search"))
  expect(searches).toEqual(["/api/skills/search?q=ab&limit=10&include_builtin=false"])
})

const EnvironmentProvider = ChatEnvironmentProvider as FunctionComponent<{ value: ChatEnvironment; children?: ReactNode }>

it("切换模式关闭已展开的补全菜单并保留输入内容", async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const editor = new Editor({
    extensions: [
      StarterKit,
      SkillMention.configure({ suggestion: { char: "/", pluginKey: skillMentionSuggestionKey, items: () => [] } }),
    ],
  })
  const root = createRoot(document.createElement("div"))
  let setMode: (mode: ChatEnvironment["renderMode"]) => void = () => {}
  function Probe() {
    useDismissSkillSuggestionsOnModeChange(editor)
    return null
  }
  // 与内置 Web 一样：渲染模式经聊天环境传给富输入
  function Harness() {
    const [renderMode, setRenderMode] = useState<ChatEnvironment["renderMode"]>("developer")
    setMode = setRenderMode
    return createElement(EnvironmentProvider, { value: { renderMode } }, createElement(Probe))
  }
  try {
    act(() => root.render(createElement(Harness)))
    await act(async () => {
      editor.commands.setContent("<p>/skill</p>")
      editor.commands.setTextSelection(7)
    })
    expect(skillMentionSuggestionKey.getState(editor.state)?.active).toBe(true)
    act(() => setMode("normal"))
    expect(skillMentionSuggestionKey.getState(editor.state)?.active).toBe(false)
    expect(editor.getText()).toBe("/skill")
  } finally {
    act(() => root.unmount())
    editor.destroy()
  }
})

it("不同 client 的技能清单互不串，换身份后重新取", async () => {
  const clientFor = (skillId: string) => {
    const calls = { count: 0 }
    const c = {
      json: async (_method: string, path: string) => {
        if (path === "/api/skills") {
          calls.count += 1
          return [{ ...local, skill_id: skillId }]
        }
        throw new Error(`unexpected ${path}`)
      },
    } as unknown as BladeClient
    return { client: c, calls }
  }
  const a = clientFor("skill-of-a")
  const b = clientFor("skill-of-b")
  expect(ids(await getSkillSuggestions("", { client: a.client, sessionId: null, renderMode: "normal" }))).toEqual(["skill-of-a"])
  expect(ids(await getSkillSuggestions("", { client: b.client, sessionId: null, renderMode: "normal" }))).toEqual(["skill-of-b"])
  await getSkillSuggestions("", { client: a.client, sessionId: null, renderMode: "normal" })
  expect(a.calls.count).toBe(1)
  resetInputCaches(a.client)
  await getSkillSuggestions("", { client: a.client, sessionId: null, renderMode: "normal" })
  expect(a.calls.count).toBe(2)
})

it("首页空词补全也列出 Hub 已装技能（含固定流程），与本地重复的只留一份", async () => {
  const installedClient = {
    json: vi.fn(async (_method: string, path: string) => {
      if (path === "/api/skills") return [local]
      if (path === "/api/skills/installed") {
        return [
          { id: "my-skill", display_name: "重复", description: "" },
          { id: "org/weekly", display_name: "周报", description: "生成周报", has_flow: true },
        ]
      }
      throw new Error(`unexpected ${path}`)
    }),
  } as unknown as BladeClient
  const items = await getSkillSuggestions("", { client: installedClient, sessionId: null, renderMode: "normal" })
  expect(ids(items)).toEqual(["my-skill", "org/weekly"])
  expect(items[1]).toMatchObject({ hasFlow: true, installed: true, local: false })
})

it("Hub 慢时首页空词补全不等它，本地先出", async () => {
  const slowClient = {
    json: vi.fn(async (_method: string, path: string) => {
      if (path === "/api/skills") return [local]
      if (path === "/api/skills/installed") return new Promise(() => {})
      throw new Error(`unexpected ${path}`)
    }),
  } as unknown as BladeClient
  const started = Date.now()
  expect(ids(await getSkillSuggestions("", { client: slowClient, sessionId: null, renderMode: "normal" }))).toEqual([
    "my-skill",
  ])
  expect(Date.now() - started).toBeLessThan(2000)
})

it("本地技能很多时 Hub 已装的仍在首页菜单里", async () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ ...local, skill_id: `local-${i}` }))
  const crowdedClient = {
    json: vi.fn(async (_method: string, path: string) => {
      if (path === "/api/skills") return many
      if (path === "/api/skills/installed") return [{ id: "org/weekly", display_name: "周报", has_flow: true }]
      throw new Error(`unexpected ${path}`)
    }),
  } as unknown as BladeClient
  const items = await getSkillSuggestions("", { client: crowdedClient, sessionId: null, renderMode: "normal" })
  expect(ids(items)).toContain("org/weekly")
})
