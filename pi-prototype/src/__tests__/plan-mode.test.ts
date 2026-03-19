import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { createPlanModeExtension } from "../plan-mode.js"

interface MockPi {
  handlers: Map<string, Function[]>
  tools: { name: string; execute?: Function }[]
  activeTools: string[]
  appendedEntries: Array<{ customType: string; data: unknown }>
  registerTool: (tool: { name: string; execute?: Function }) => void
  on: (event: string, handler: Function) => void
  getAllTools: () => { name: string }[]
  setActiveTools: (toolNames: string[]) => void
  appendEntry: (customType: string, data: unknown) => void
  registerCommand: () => void
  sendMessage: () => void
}

describe("createPlanModeExtension", () => {
  it("restores full executing tool set after confirm_plan", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "plan-mode-"))
    try {
      await writeFile(
        join(workspace, "plan.yaml"),
        [
          "title: test plan",
          "steps:",
          "  - id: step-1",
          "    title: 执行步骤",
          "    skill: 示例技能",
          "    skill_id: demo/example-skill",
        ].join("\n"),
        "utf8",
      )

      const pi = createMockPi([
        "read",
        "grep",
        "find",
        "ls",
        "bash",
        "edit",
        "write",
        "search_skills",
        "get_skill_content",
        "list_skill_tools",
        "get_skill_tool_detail",
        "run_skill_tool",
        "download_skill",
        "spawn_agent",
        "askUserQuestion",
      ])

      createPlanModeExtension({
        workspace,
        sessionDir: workspace,
        skillClient: {
          download: async () => {
            throw new Error("download disabled in test")
          },
        } as never,
      })(pi as never)

      const sessionStart = getSingleHandler(pi, "session_start")
      await sessionStart({}, createMockContext())

      const beforeAgentStart = getSingleHandler(pi, "before_agent_start")
      await beforeAgentStart({}, createMockContext())
      expect(pi.activeTools).toEqual([
        "read",
        "grep",
        "find",
        "ls",
        "search_skills",
        "get_skill_content",
        "askUserQuestion",
        "write_plan",
        "confirm_plan",
      ])

      const confirmPlan = pi.tools.find((tool) => tool.name === "confirm_plan")?.execute
      expect(confirmPlan).toBeTypeOf("function")

      await confirmPlan?.(
        "tool-call-1",
        {},
        undefined,
        undefined,
        createMockContext({
          ui: {
            select: async () => "确认并进入执行阶段",
            input: async () => undefined,
            setStatus: () => undefined,
          },
        }),
      )

      expect(pi.activeTools).toEqual([
        "read",
        "grep",
        "find",
        "ls",
        "bash",
        "edit",
        "write",
        "search_skills",
        "get_skill_content",
        "list_skill_tools",
        "get_skill_tool_detail",
        "run_skill_tool",
        "download_skill",
        "spawn_agent",
        "askUserQuestion",
      ])

      await beforeAgentStart({}, createMockContext())
      expect(pi.activeTools).toEqual([
        "read",
        "grep",
        "find",
        "ls",
        "bash",
        "edit",
        "write",
        "search_skills",
        "get_skill_content",
        "list_skill_tools",
        "get_skill_tool_detail",
        "run_skill_tool",
        "download_skill",
        "spawn_agent",
        "askUserQuestion",
      ])
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })
})

function createMockPi(initialToolNames: string[]): MockPi {
  const handlers = new Map<string, Function[]>()
  const tools = initialToolNames.map((name) => ({ name }))
  let activeTools = [...initialToolNames]
  const appendedEntries: Array<{ customType: string; data: unknown }> = []

  return {
    handlers,
    tools,
    get activeTools() {
      return activeTools
    },
    set activeTools(value: string[]) {
      activeTools = value
    },
    appendedEntries,
    registerTool(tool) {
      tools.push(tool)
    },
    on(event, handler) {
      const existing = handlers.get(event) ?? []
      existing.push(handler)
      handlers.set(event, existing)
    },
    getAllTools() {
      return tools.map((tool) => ({ name: tool.name }))
    },
    setActiveTools(toolNames) {
      activeTools = [...toolNames]
    },
    appendEntry(customType, data) {
      appendedEntries.push({ customType, data })
    },
    registerCommand() {},
    sendMessage() {},
  }
}

function createMockContext(
  overrides?: Partial<{
    hasUI: boolean
    sessionManager: { getEntries: () => unknown[] }
    ui: {
      select: (...args: unknown[]) => Promise<string | undefined>
      input: (...args: unknown[]) => Promise<string | undefined>
      setStatus: (...args: unknown[]) => void
    }
  }>,
) {
  return {
    hasUI: overrides?.hasUI ?? true,
    sessionManager: overrides?.sessionManager ?? { getEntries: () => [] },
    ui:
      overrides?.ui ??
      ({
        select: async () => undefined,
        input: async () => undefined,
        setStatus: () => undefined,
      } as const),
  }
}

function getSingleHandler(pi: MockPi, event: string): Function {
  const handlers = pi.handlers.get(event) ?? []
  expect(handlers).toHaveLength(1)
  return handlers[0]
}
