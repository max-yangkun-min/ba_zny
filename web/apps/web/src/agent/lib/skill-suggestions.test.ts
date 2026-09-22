// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useSkillIdFilter } from "../hooks/use-skills"
import { visibleSkillIds } from "./skill-visibility"
import { Editor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import {
  SkillMention,
  skillMentionSuggestionKey,
} from "../components/chat/extensions/skill-mention"
import { useDismissSkillSuggestionsOnModeChange } from "../hooks/use-dismiss-skill-suggestions-on-mode-change"
import { searchSkills } from "../api/skills"
import { getSkillSuggestions } from "./skill-suggestions"
import { useRenderModeStore } from "../../stores/render-mode-store"
vi.mock("../api/skills", () => {
  const builtin = {
    skill_id: "platform",
    display_name: "Platform",
    description: "skill",
    local: true,
    builtin: true,
  }
  const local = {
    skill_id: "my-skill",
    display_name: "我的技能",
    description: "skill",
    local: true,
    builtin: false,
  }
  return {
    listSkills: async () => [builtin, local],
    listSessionSkills: async () => [builtin, local],
    searchSkills: vi.fn(async () => [
      builtin,
      {
        skill_id: "hub/skill",
        description: "skill",
        local: false,
        builtin: false,
        installed: true,
      },
    ]),
  }
})
beforeEach(() => useRenderModeStore.setState({ renderMode: "normal" }))
it.each([null, "session-a"])(
  "首页和会话 %s 空词补全保留本地技能、隐藏内置技能",
  async (sessionId) => {
    expect((await getSkillSuggestions("", { sessionId })).map((item) => item.skillId)).toEqual([
      "my-skill",
    ])
  },
)
it("搜索过滤本地和远程内置项，保留商店技能", async () => {
  expect(
    (await getSkillSuggestions("skill", { sessionId: "a" })).map((item) => item.skillId),
  ).toEqual(["my-skill", "hub/skill"])
})
it("开发者保留全部，退出后下一次补全隐藏内置项", async () => {
  useRenderModeStore.setState({ renderMode: "developer" })
  expect((await getSkillSuggestions("", { sessionId: "a" })).map((item) => item.skillId)).toEqual([
    "platform",
    "my-skill",
  ])
  useRenderModeStore.setState({ renderMode: "lite" })
  expect((await getSkillSuggestions("", { sessionId: "a" })).map((item) => item.skillId)).toEqual([
    "my-skill",
  ])
})

it.each(["normal", "lite", "developer"] as const)(
  "%s 搜索在服务端限额前过滤",
  async (renderMode) => {
    useRenderModeStore.setState({ renderMode })
    await getSkillSuggestions("skill", { sessionId: "a" })
    expect(searchSkills).toHaveBeenLastCalledWith(
      "skill",
      10,
      undefined,
      renderMode === "developer",
    )
  },
)

it("切换模式关闭已展开的补全菜单并保留输入内容", async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  useRenderModeStore.setState({ renderMode: "developer" })
  const editor = new Editor({
    extensions: [
      StarterKit,
      SkillMention.configure({
        suggestion: {
          char: "/",
          pluginKey: skillMentionSuggestionKey,
          items: () => [],
        },
      }),
    ],
  })
  const root = createRoot(document.createElement("div"))
  function Harness() {
    useDismissSkillSuggestionsOnModeChange(editor)
    return null
  }
  try {
    act(() => root.render(createElement(Harness)))
    await act(async () => {
      editor.commands.setContent("<p>/skill</p>")
      editor.commands.setTextSelection(7)
    })
    expect(skillMentionSuggestionKey.getState(editor.state)?.active).toBe(true)
    act(() => useRenderModeStore.setState({ renderMode: "normal" }))
    expect(skillMentionSuggestionKey.getState(editor.state)?.active).toBe(false)
    expect(editor.getText()).toBe("/skill")
  } finally {
    act(() => root.unmount())
    editor.destroy()
  }
})


it("已保存的技能引用随模式过滤显示，保留未知商店引用和原始配置", async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const savedIds = ["platform", "my-skill", "hub/skill"]
  const originalIds = [...savedIds]
  const catalog = [{ skill_id: "platform", builtin: true }, { skill_id: "my-skill" }]
  expect(visibleSkillIds(savedIds, undefined, "normal")).toEqual([])
  expect(visibleSkillIds(savedIds, undefined, "developer")).toEqual(savedIds)
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } } })
  client.setQueryData(["skills"], catalog)
  const container = document.createElement("div")
  const root = createRoot(container)
  function SavedSkills() {
    const filter = useSkillIdFilter()
    return createElement("span", null, filter(savedIds).join(","))
  }
  try {
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(SavedSkills))))
    expect(container.textContent).toBe("my-skill,hub/skill")
    for (const mode of ["developer", "lite", "normal"] as const) {
      await act(async () => useRenderModeStore.setState({ renderMode: mode }))
      expect(container.textContent).toBe(mode === "developer" ? savedIds.join(",") : "my-skill,hub/skill")
      expect(savedIds).toEqual(originalIds)
    }
  } finally {
    await act(async () => root.unmount())
    client.clear()
  }
})
